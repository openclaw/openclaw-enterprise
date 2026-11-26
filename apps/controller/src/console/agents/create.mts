import type {
  Agent,
  AgentCredentialSourceBinding,
  Configuration,
  CredentialSourceReference,
  HarnessAuthBinding,
  InstallationCapabilities,
  Namespace,
  NamespaceCallerPermissionsResponse,
  PluginApprovers,
  AgentPluginCredentialSlot,
  PresetLaunchSettings,
  SecretBinding,
  SecretBindings,
  SecretMetadata,
  SecretReference,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
import {
  namedDenial,
  type RequestOptions,
  requestFailure,
  responseFields,
} from "../api-client.mjs";
import { sameValue } from "../carry.mjs";
import defaultCodexPreset from "../default-codex-preset.mjs";
import type { createDraftStore } from "../drafts.mjs";
import {
  button,
  element,
  field as formField,
  fieldError,
  focusSaveOutcome,
  followEditorError,
  jsonObjectDiagnostic,
  mayReturnFocus,
  REVEAL_FIELD,
  revealField,
  setDescription,
  setFieldError,
  setHidden,
  setStatusTone,
  setText,
  setUnavailable,
  statusBlock,
  validateFields,
  requestIdText,
  withRequestId,
} from "../dom.mjs";
import { WORKSPACE_DEFAULTS, WORKSPACE_DEFAULTS_ID } from "../workspace-defaults.mjs";
import {
  CODEX_SOURCE_DESTINATION_HINT,
  EMBEDDED_SOURCE_HINT,
  configuredHarnessId,
  credentialSourceOperateDenial,
  modelCredentialSourceSelection,
  harnessAuthDescription,
  modelSourceProvider,
  type ModelSourcePurpose,
} from "./harness-auth.mjs";
import {
  createCredentialSourcePicker,
  staticCredentialSourceSelection,
} from "../credential-source-picker.mjs";
import { type DeviceLogin, createDeviceLogin, deviceLoginOffered } from "./device-login.mjs";
import {
  ACCESS_NOT_INCLUDED,
  agentCreateDenied,
  askAdministratorTo,
  CONFIGURATION_CREATE_REFUSED,
} from "./access-reasons.mjs";
import { createRepositoryFields, FIRST_REPOSITORY_DEPLOYMENT_WARNING } from "./repositories.mjs";
import { ensureCredentialOperateBinding, secretOperateAnswer } from "./credential-access.mjs";
import {
  createSecretReferenceField,
  NEW_SECRET_OPERATE_DENIED,
  NEW_SECRET_OPERATE_REMEDY,
  secretMetadata,
} from "./secret-picker.mjs";
import { createNetworkProxyFields, type NetworkProxyDraft } from "./network-proxy.mjs";
import {
  changeConfigurationBinding,
  createConfigurationCredentialBindings,
} from "./configuration-credentials.mjs";
import { workspaceFileProblem } from "./workspace.mjs";
import { namespaceNameProblem } from "../namespaces.mjs";
import {
  createPresetFields,
  type PresetDraft,
  presetVariableLabels,
  type PresetReturn,
  refusedPresetVariables,
} from "./presets.mjs";
import { provisioningJob } from "./provisioning-job.mjs";
import {
  createProvisioningProgress,
  type ProvisioningProgressView,
} from "./provisioning-progress.mjs";
import { createPluginDiscovery } from "./plugin-discovery.mjs";
import {
  pluginConnectionControl,
  retirePluginConsent,
  type SlotConnection,
} from "./plugin-connection.mjs";
import { createSlackApproverField } from "./slack-approvers.mjs";
import { renderChannels } from "../channels.mjs";
import { slack } from "../channels/slack.mjs";
import {
  createSlackCredentialBindingFields,
  slackCredentialBindingKeys,
  SLACK_SECRET_BINDINGS,
} from "./credentials.mjs";
import {
  createDirectCredentialSourcesEditor,
  directCredentialSourceBindings,
  nonDirectCredentialSourceBindings,
  type DirectCredentialSourceRowDraft,
} from "./direct-credential-sources.mjs";
import {
  administratorMessage,
  type AgentNavigation,
  channelBindingRefusal,
  channelMissingBindingRefusal,
  describeFailure,
  GENERIC_CONFLICT,
  link,
  message,
  NAMESPACE_MISSING,
  NAMESPACE_RECHECK_MS,
  namespaceCreation,
  namespacePath,
  neutralDeploymentOutcome,
  preAdmissionRefusal,
  PROVISIONING_DIFFERENT_PLAN,
  rejectionMessage,
} from "./list.mjs";

type ApplyPreset = Parameters<typeof createPresetFields>[1];
type PresetOptions = Partial<Parameters<ApplyPreset>[1]>;
type Permissions = Static<typeof NamespaceCallerPermissionsResponse>["data"];
type CreateRequest = (
  path: string,
  options?: RequestOptions & { revalidate?: false; rereadOnResume?: true; readOnly?: true },
) => Promise<unknown>;
type CredentialReference = SecretReference | CredentialSourceReference;
type Repositories = ReturnType<typeof createRepositoryFields>;
type RegisteredCredential = { id: string };
type SavedAgent = Pick<Agent, "id" | "name" | "configurationId">;
type SavedConfiguration = Pick<Configuration, "id" | "secretBindings">;

export interface CreateAgentContext extends AgentNavigation {
  view: HTMLElement;
  operatorId: string;
  namespaceId: string;
  namespace: Namespace | undefined;
  namespaceMissing?: boolean;
  installationAdmin: boolean | null;
  permissions: Permissions | null | undefined;
  // The Namespace permission answer's secrets.create, for inline Create Secret.
  secretsCreateAllowed?: (() => Promise<boolean | undefined>) | undefined;
  drafts: ReturnType<ReturnType<typeof createDraftStore>["scope"]>;
  request: CreateRequest;
  isCurrent(): boolean;
  onExpired(): void;
  onResume?(resume: () => void): void;
  setTitle(title: string): void;
  setDiscardOnExit(discard: boolean): void;
  holdWhileWriting(hold: { writing(): boolean; held(): void }): void;
  setDraftCapture(
    capture: (() => CreateAgentDraft) | null,
    unsaved?: (draft?: CreateAgentDraft) => boolean,
  ): void;
}

// Only fields this editor changes. Preserve other native configuration and model metadata.
type ModelSettings = Record<string, unknown>;
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function objectFields(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

// Object spread keeps array indexes and string code units too. Draft reads must not decide
// which enumerable user fields survive a merge; the API owns full schema validation.
function spreadFields(value: unknown): Record<string, unknown> {
  return { ...(value ?? {}) };
}

function modelPrimaryValue(selection: unknown): unknown {
  return typeof selection === "string" ? selection : objectFields(selection).primary;
}

function modelPrimary(selection: unknown): string | undefined {
  const primary = modelPrimaryValue(selection);
  return typeof primary === "string" ? primary : undefined;
}

function configuredModelSelection(values: Record<string, unknown> | undefined): unknown {
  const agents = objectFields(values?.agents);
  const defaults = objectFields(agents.defaults).model;
  // Keep the original candidate order, including non-text primaries, so initialization can
  // explain a broken Preset instead of silently opening it with a different model.
  if (modelPrimaryValue(defaults)) {
    return defaults;
  }
  const entry = Object.values(objectFields(agents.entries)).find(
    (entry) => isObject(entry) && modelPrimaryValue(entry.model),
  );
  return isObject(entry) ? entry.model : defaults;
}

export interface CreateAgentDraft {
  rendered: PresetLaunchSettings;
  presetOptions: PresetOptions;
  touched: boolean;
  nativeAdmin: boolean;
  inputs: Record<string, string>;
  edited: boolean;
  manualModel: boolean;
  networkProxy?: NetworkProxyDraft;
  // The original native disable while the editor supplies Dedicated transport.
  nativeCodexEntry?: Record<string, unknown> | undefined;
  pendingModelSettings: ModelSettings | undefined;
  pendingPrimaryModel: string | undefined;
  pendingModelSelections: Record<string, unknown> | undefined;
  configurationSecretBindings: SecretBindings;
  stagedNativeSlackBindings: Record<string, SecretBinding | null>;
  pluginApprovers: PluginApprovers | undefined;
  oauthLogin: DeviceLogin | null | undefined;
  modelCredentialSource: CredentialReference | null | undefined;
  modelCredentialSecret: SecretMetadata | CredentialSourceReference | null | undefined;
  repositoryAccess: ReturnType<Repositories["access"]>;
  scopedGrants?: ReturnType<Repositories["scopedGrants"]>;
  directCredentialSources?: DirectCredentialSourceRowDraft[];
  savedSecret: SecretMetadata | undefined;
  savedCredentialSource: RegisteredCredential | undefined;
  savedConfiguration: SavedConfiguration | undefined;
  // The Preset chooser's selection and variables, applied or not.
  presetChoice?: PresetDraft | undefined;
}

interface ProvisioningAttempt {
  body: Record<string, unknown> & { requestId: string };
  acknowledged: boolean;
  statusUrl?: string | undefined;
  revisionId?: string;
}

type ProvisioningContext = Pick<CreateAgentContext, "request" | "namespaceId" | "isCurrent"> & {
  progress: ProvisioningProgressView;
};
type ProvisioningJob = ReturnType<typeof provisioningJob>;
// The API's duplicate-name sentence. Other Agent conflicts reach the client as generic text,
// so only this one is shown as sent.
const AGENT_NAME_CONFLICT =
  "An Agent with this name already exists in this Namespace. Choose a different name.";
const AGENT_NAME_TAKEN_FIELD = "Another Agent in this Namespace has this name.";

function agentSaveAccessReason(
  denial: string | undefined,
  namespaceId: string,
  request: {
    configurationId: string;
    harnessAuth: HarnessAuthBinding;
    credentialSources: readonly AgentCredentialSourceBinding[] | undefined;
    nativeAdmin?: boolean;
  },
) {
  if (!denial) {
    return;
  }
  // Interpret only complete caller-denial sentences for inputs submitted by this form.
  const matches = (
    kind: "Configuration" | "CredentialSource" | "Secret" | "ServiceAccount",
    action: "read" | "update" | "operate",
    id?: string,
  ) => {
    const target = id === undefined ? `a ${kind} this request uses` : `${kind} ${id}`;
    return (
      denial ===
      `Not authorized: this needs ${kind} ${action} on ${target}. Ask an Installation administrator to grant it.`
    );
  };
  const { configurationId, harnessAuth, credentialSources, nativeAdmin } = request;
  const source =
    "source" in harnessAuth && harnessAuth.source.namespaceId === namespaceId
      ? harnessAuth.source
      : undefined;
  if (matches("Configuration", "read", configurationId)) {
    return "You need Configuration read on the saved Configuration.";
  }
  if (nativeAdmin && matches("Configuration", "update", configurationId)) {
    return "You need Configuration update on the saved Configuration.";
  }
  if (source?.kind === "secret" && matches("Secret", "operate", source.id)) {
    return "You need Secret operate on the selected model Secret.";
  }
  if (matches("Secret", "operate")) {
    // A direct Harness Secret denial can omit its identifier.
    return "You need Secret operate on a Secret this request uses.";
  }
  if (source?.kind === "service_account" && matches("ServiceAccount", "read", source.id)) {
    return "You need ServiceAccount read on the selected service account.";
  }
  if (credentialSources?.some(({ sourceId }) => matches("CredentialSource", "operate", sourceId))) {
    return "You need CredentialSource operate on a Credential Source used by this Agent.";
  }
  if (
    denial ===
      `Not authorized: this needs Agent create in Namespace ${namespaceId}. Review this permission with whoever manages IAM.` ||
    denial ===
      `Not authorized: a Restriction in Namespace ${namespaceId} denies Agent create, even for Installation administrators. Check your access and the applicable IAM Restriction.`
  ) {
    return "You need Agent create in this Namespace.";
  }
}

// The open Create Agent form rechecks its Namespace when the window regains focus. The page's own
// recheck skips any open form, because a reload would discard it (finding 2012).
let recheckOpenForm: (() => void) | null = null;
let refocusListening = false;
function onRefocus(recheck: () => void) {
  recheckOpenForm = recheck;
  if (refocusListening) {
    return;
  }
  refocusListening = true;
  window.addEventListener("focus", () => recheckOpenForm?.());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      recheckOpenForm?.();
    }
  });
}

// TODO: This starter list is intentionally hardcoded for the initial Console release.
// Revisit catalog refresh and credential-aware discovery after the basic creation flow ships.
const MODEL_CHOICES = {
  openai: [
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
  ],
  // Non-retired models as of 2026-09-24, including earlier and access-restricted releases.
  // Source: https://platform.claude.com/docs/en/about-claude/model-deprecations
  anthropic: [
    "claude-opus-5-5",
    "claude-fable-5-1",
    "claude-mythos-5-1",
    "claude-opus-5",
    "claude-fable-5",
    "claude-mythos-5",
    "claude-sonnet-5",
    "claude-haiku-4-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-opus-4-5-20251101",
    "claude-sonnet-4-6",
    "claude-sonnet-4-5-20250929",
    "claude-mythos-preview",
  ],
};

function field(label: string, input: HTMLElement, hint?: string, error?: HTMLElement) {
  const node = formField({ label, control: input, help: hint, className: "form-field" });
  if (error) {
    input.after(error);
  }
  return node;
}

function configurationTemplate(harnessId: string, nativeProvider: string, providerModel: string) {
  const providerId = harnessId === "codex" ? "codex" : nativeProvider;
  const modelReference = `${providerId}/${providerModel}`;
  let baseUrl =
    nativeProvider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1";
  if (harnessId === "codex") {
    baseUrl = "http://127.0.0.1:9";
  }
  const provider = {
    [providerId]: {
      baseUrl,
      api: nativeProvider === "anthropic" ? "anthropic-messages" : "openai-responses",
      models: [
        {
          id: providerModel,
          name: providerModel,
          ...(harnessId === "openclaw" && nativeProvider === "openai"
            ? {
                contextWindow: 128000,
                maxTokens: 8192,
                reasoning: true,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              }
            : {}),
        },
      ],
    },
  };

  const { plugins, ...base } = structuredClone(defaultCodexPreset.template.configuration.values);
  return {
    ...base,
    ...(providerModel
      ? {
          agents: {
            defaults: {
              model: modelReference,
              models: { [modelReference]: { agentRuntime: { id: harnessId } } },
            },
          },
          models: { providers: provider },
        }
      : {}),
    // Codex model transport must use its authenticated app server, never direct HTTP.
    ...(harnessId === "codex" ? { plugins } : {}),
  };
}

// How Kubernetes Compute's refusal of a Dedicated Agent it cannot place begins.
const PLACEMENT_REFUSAL = "Dedicated Agents need ";

// The first sentence of a Driver refusal that names a setting: the requirement, without the
// advice that follows it.
function settingRequirement(refusal: string): string {
  return refusal.split(/(?<=\.)\s+/u)[0] ?? refusal;
}

// How Agent save refuses a Harness authentication method the Compute Driver does not deliver to
// the Agent's topology. It ends with ": change harnessAuth or executionMode.", which a Preset's
// operator-managed binding leaves this form unable to do.
const HARNESS_AUTH_REFUSAL = "Agent setting harnessAuth.method must be ";

// That refusal for an operator-managed Preset binding: the requirement, then what an operator
// changes (finding 2427).
function runtimeBindingRefusal(refusal: string): string {
  const requirement = refusal.replace(/: change [^:]*$/u, ".");
  return `This Preset's operator-managed credentials need a Compute Driver that supplies them. ${requirement} Ask an Installation administrator to change the Preset's harnessAuth or the Compute Driver, or start without a Preset.`;
}

function selectedHarnessAuth(
  method: string,
  source: CredentialReference | null | undefined,
): HarnessAuthBinding {
  if (method === "credential_source" && source?.kind === "credential_source") {
    return { method, sourceId: source.id };
  }
  if (method === "codex_pat" && source?.kind === "secret") {
    return { method, source };
  }
  if (method === "api_key" && source?.kind === "secret") {
    return { method, source };
  }
  throw new Error("Choose a model credential for the selected authentication method.");
}

function createdStaticSource(
  value: unknown,
  namespaceId: string,
  name: string,
  preset: "openai" | "codex-pat" | undefined,
): RegisteredCredential {
  const source = responseFields(value);
  const config = responseFields(source.config);
  if (
    typeof source.id !== "string" ||
    !source.id ||
    source.namespaceId !== namespaceId ||
    source.name !== name ||
    source.type !== "static" ||
    source.state !== "ready" ||
    config.provider_preset !== preset ||
    !sameValue(source.ref, { kind: "credential_source", namespaceId, id: source.id })
  ) {
    throw new Error("The response did not confirm the requested ready Credential Source.");
  }
  return { id: source.id };
}

function createClientRequestId() {
  return `req_${crypto.randomUUID()}`;
}

function provisioningStatusText(status: string) {
  switch (status) {
    case "queued":
      return "Provisioning queued…";
    case "running":
      return "Provisioning Agent…";
    case "succeeded":
      return "Provisioning finished. Opening Agent details…";
    case "failed":
      return "Provisioning failed.";
    case "cancelled":
      return "Provisioning was cancelled.";
    default:
      return "Provisioning Agent…";
  }
}

// The server's own sentence for a refused request, unless it is a catch-all answer (finding
// 1609). Among 5xx answers only a 503 whose code the API sends before admission refuses the
// request (finding 1635); any other 5xx, including a 503 without such a code, leaves its
// outcome unknown.
function namedRefusal(cause: unknown) {
  const error = requestFailure(cause);
  const message = error.serverMessage;
  if (message === undefined) {
    return undefined;
  }
  if (error.status === 409) {
    return message === GENERIC_CONFLICT ? undefined : message;
  }
  return preAdmissionRefusal(error);
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Failed provisioning codes that a retry of the same job cannot fix: the worker rejected
// the request (a taken name, a scope or authorization rejection, a Namespace or Agent
// lifecycle change, an Installation Driver change the stored plan no longer passes, or a
// Secret Driver switch) or the job was cancelled. Every other code, including the worker's
// PROVISIONING_FAILED and PROVISIONING_WORK_NOT_FOUND, keeps Retry.
const PERMANENT_PROVISIONING_CODES = new Set(["PROVISIONING_REJECTED", "PROVISIONING_CANCELLED"]);

function canRetryFailedProvisioning(job: ProvisioningJob) {
  // A rejection after the job created its Agent (stopped, no versions) still owns that name;
  // only the job's retry can finish it.
  return (
    job.revisionId === undefined &&
    (!PERMANENT_PROVISIONING_CODES.has(job.error?.code ?? "") ||
      (job.error?.code === "PROVISIONING_REJECTED" && typeof job.agentId === "string"))
  );
}

// Stop and Delete are the only operations that cancel provisioning, and a Stop keeps the Agent
// and its name. So a cancelled job whose Agent is still there, and not being deleted, was
// stopped (finding 1376): "kept". A deleted Agent is "gone". When the Agent cannot be read, the
// console cannot tell which, so it claims neither: "unknown".
async function cancelledAgentState(request: CreateRequest, namespaceId: string, agentId?: string) {
  if (typeof agentId !== "string" || !agentId) {
    return "gone";
  }
  try {
    const agent = await request(
      `${namespacePath(namespaceId)}/agents/${encodeURIComponent(agentId)}`,
    );
    return responseFields(agent).status === "deleting" ? "gone" : "kept";
  } catch (error) {
    return requestFailure(error).status === 404 ? "gone" : "unknown";
  }
}

// An outage, unlike the Installation's shape, needs no administrator change (finding 1624). Agent
// save and deploy answer 503 for every harness until the selected Sandbox Driver returns.
// The provisioning API's refusal for a deleted resource names its kind and ID.
const DELETED_PROVISIONING_RESOURCE =
  /^(Secret|Credential source|ServiceAccount) ([^,]+), which this provisioning request uses, was deleted\./;
const SANDBOX_DRIVER_OUTAGE =
  "Agents cannot be created right now: this installation's Sandbox Driver is unavailable. Reload this page to check again, or ask an Installation administrator if it persists.";
// Without native worker support the Installation does not say why (finding 1612), unless it
// lists Embedded: then it selects no Sandbox Driver, and the reason is exact (finding 2384).
const NATIVE_WORKERS_UNAVAILABLE =
  "Dedicated OpenClaw is unavailable: this installation has no Sandbox Driver that can provision it, or its OpenClaw runtime lacks native worker support. Choose the Codex harness, or Embedded execution if the installation selects no Sandbox Driver. Otherwise an Installation administrator must select a Sandbox Driver that can provision dedicated OpenClaw, or a runtime with native worker support.";
const NO_SANDBOX_DRIVER_DEDICATED =
  "Dedicated OpenClaw is unavailable: this installation selects no Sandbox Driver. Choose the Codex harness or Embedded execution, or ask an Installation administrator to select a Sandbox Driver that can provision dedicated OpenClaw.";
// A refused read returns false. An unavailable read returns undefined so Create can try again.
async function firstDeploymentReadable(
  request: CreateRequest,
  namespaceId: string,
  job: { agentId: string; revisionId: string },
  signal: AbortSignal,
) {
  try {
    await request(
      `${namespacePath(namespaceId)}/agents/${encodeURIComponent(job.agentId)}/deployments/${encodeURIComponent(job.revisionId)}`,
      { signal },
    );
    return true;
  } catch (error) {
    const { status } = requestFailure(error);
    if (status === 401) {
      throw error;
    }
    return status === 403 || status === 404 ? false : undefined;
  }
}

// The wait a job names for its first deployment (findings 1617, 1690, 1881): a full Pod quota or
// an image the nodes cannot pull stands alone, since someone must act on it, and so does a stop,
// which provisioning no longer continues. Other waits follow the provisioning line. The job's own
// PROVISIONING_DEPLOYMENT_PENDING says no more than that line, so the line stays.
const STANDALONE_JOB_WAITS = new Set([
  "NAMESPACE_POD_QUOTA_EXCEEDED",
  "REVISION_IMAGE_PULL_FAILED",
  "AGENT_STOP_YIELDED",
]);

function jobDeploymentWait(job: ProvisioningJob) {
  const attempt = job.progress?.lastAttempt;
  if (
    typeof attempt?.message !== "string" ||
    !attempt.message ||
    attempt.code === "PROVISIONING_DEPLOYMENT_PENDING"
  ) {
    return null;
  }
  return STANDALONE_JOB_WAITS.has(attempt.code)
    ? attempt.message
    : `${provisioningStatusText("running")} ${attempt.message}`;
}

async function waitForProvisioning({
  request,
  progress,
  first,
  namespaceId,
  observeJob,
  isCurrent,
}: ProvisioningContext & {
  first: ProvisioningJob;
  observeJob: (value: unknown) => ProvisioningJob;
}) {
  let current = first;
  // A started job goes back to queued between retries. Keep one label once it has started,
  // and write it only when it changes, since this rereads every second (finding 1424).
  let started = false;
  let deploymentRefused = false;
  while (current?.status === "queued" || current?.status === "running") {
    // Give the optional deployment read one poll interval, including its response body.
    const probe = new AbortController();
    const nextPoll = wait(1_000).then(() => probe.abort());
    const { agentId, revisionId } = current;
    // After handoff, the Deployment tab owns progress and recovery. The job can still be
    // readable when the deployment is refused.
    if (agentId && revisionId && !deploymentRefused) {
      const readable = await firstDeploymentReadable(
        request,
        namespaceId,
        { agentId, revisionId },
        probe.signal,
      );
      if (!isCurrent()) {
        throw new DOMException("View closed", "AbortError");
      }
      if (readable) {
        return { agentId, revisionId, tab: "deployment" as const };
      }
      deploymentRefused = readable === false;
    }
    started ||= current.status === "running";
    // A refusal also clears detail from the earlier job read, which may predate an access
    // change. The line explains the missing detail and keeps following the job (ask 3): the
    // job's own wait text is dropped, not the job.
    progress.note(
      deploymentRefused ? "Deployment details are unavailable." : jobDeploymentWait(current),
    );
    progress.report(current);
    await nextPoll;
    if (!isCurrent()) {
      throw new DOMException("View closed", "AbortError");
    }
    const next = await request(first.url);
    current = observeJob(next);
  }
  // A Stop during the first deployment (REVISION_STOPPED) or before it (PROVISIONING_CANCELLED)
  // is the owner's choice, not a failure to repair.
  const cancelledAgent =
    current?.status === "failed" && current.error?.code === "PROVISIONING_CANCELLED"
      ? await cancelledAgentState(request, namespaceId, current.agentId)
      : null;
  const neutralOutcome =
    cancelledAgent === "kept"
      ? "stopped"
      : neutralDeploymentOutcome({
          status: current.status,
          error: current.error?.code === undefined ? null : { code: current.error.code },
        });
  // The status line names where the job ended; the error line below owns the reason and the
  // action.
  progress.finish(
    current,
    current?.status === "succeeded"
      ? "succeeded"
      : neutralOutcome === "stopped"
        ? "stopped"
        : neutralOutcome === "superseded"
          ? "superseded"
          : "failed",
  );
  // A failed job's reason leads the form's error line, so its status line would only repeat
  // that it failed (finding 2423).
  if (current?.status !== "succeeded") {
    throw new ProvisioningFailure(current, neutralOutcome, cancelledAgent === "unknown");
  }
  if (typeof current.agentId !== "string" || !current.agentId) {
    throw new Error("Provisioning status did not include an Agent.");
  }
  if (typeof current.revisionId !== "string" || !current.revisionId) {
    throw new Error("Provisioning status did not include an AgentRevision.");
  }
  return {
    agentId: current.agentId,
    revisionId: current.revisionId,
    // A refused deployment read keeps the reader on the form: the deployment tab belongs to a
    // caller who may read it, so the completed line offers the Agent's page instead of the
    // form forcing it open.
    tab: deploymentRefused ? undefined : ("configuration" as const),
  };
}

class ProvisioningFailure extends Error {
  readonly job: ProvisioningJob;
  readonly neutralOutcome: ReturnType<typeof neutralDeploymentOutcome>;
  readonly agentUnknown: boolean;
  readonly failed: boolean;
  readonly canRetry: boolean;

  constructor(
    job: ProvisioningJob,
    neutralOutcome: ReturnType<typeof neutralDeploymentOutcome>,
    agentUnknown: boolean,
  ) {
    super(job.error?.message ?? "Provisioning did not complete.");
    this.job = job;
    this.neutralOutcome = neutralOutcome;
    this.agentUnknown = agentUnknown;
    this.failed = job.status === "failed";
    this.canRetry = !neutralOutcome && this.failed && canRetryFailedProvisioning(job);
  }
}

async function finishProvisioningAttempt({
  request,
  progress,
  namespaceId,
  attempt,
  retryUrl,
  isCurrent,
}: ProvisioningContext & { attempt: ProvisioningAttempt; retryUrl?: string | undefined }) {
  progress.begin();
  const provisionPath = `${namespacePath(namespaceId)}/agents/provision`;
  const provisioned =
    retryUrl === undefined
      ? await request(provisionPath, {
          method: "POST",
          body: attempt.body,
        })
      : await request(`${retryUrl}/retry`, { method: "POST" });
  attempt.acknowledged = true;
  function observeJob(value: unknown) {
    const job = provisioningJob(value, provisionPath, attempt.body.requestId, attempt.statusUrl);
    // A job can acquire its first revision at handoff. Once observed, that revision belongs
    // to this request across subsequent polls and explicit recovery attempts.
    if (attempt.revisionId !== undefined && job.revisionId !== attempt.revisionId) {
      throw new Error("The provisioning response did not identify the expected revision.");
    }
    attempt.statusUrl = job.url;
    if (typeof job.revisionId === "string" && job.revisionId) {
      attempt.revisionId = job.revisionId;
    }
    return job;
  }
  const accepted = observeJob(provisioned);
  progress.report(accepted);
  return waitForProvisioning({
    request,
    progress,
    first: accepted,
    namespaceId,
    observeJob,
    isCurrent,
  });
}

// The warning can wrap onto more lines than the default scroll padding allows.
// Measure the mounted bar so native focus scrolling clears it, including after Back.
const createActionsSelector = "#create-agent-form ~ .form-actions";
let actionSize: ResizeObserver | undefined;
function observeCreateActions(actions = document.querySelector(createActionsSelector)) {
  if (!actions) {
    return;
  }
  actionSize ??= new ResizeObserver((entries, observer) => {
    for (const { target } of entries) {
      if (!target.isConnected) {
        observer.unobserve(target);
        if (!document.querySelector(createActionsSelector)) {
          document.documentElement.style.removeProperty("--create-actions-height");
        }
        continue;
      }
      document.documentElement.style.setProperty(
        "--create-actions-height",
        `${Math.ceil(target.getBoundingClientRect().height)}px`,
      );
    }
  });
  actionSize.observe(actions, { box: "border-box" });
}

export function renderCreateAgent(
  context: CreateAgentContext,
  restored?: unknown,
  returning?: PresetReturn,
) {
  // This scoped draft is written only by captureDraft below.
  const draft = restored as CreateAgentDraft | undefined;
  context.setTitle("Create Agent");
  if (draft) {
    renderAgentForm(context, draft.rendered, draft.presetOptions, draft);
    return;
  }
  context.setDiscardOnExit(false);
  context.setDraftCapture(null);
  // The permission answer refuses up front what the API would refuse at submit (finding 1521),
  // and so does a Namespace that takes no new Agent (finding 1895). Gating only: an unknown
  // answer keeps the start page, and the API still decides.
  const notReady = createNamespaceState(context);
  const unavailable =
    context.permissions?.agents?.create === false
      ? agentCreateDenied(context.permissions)
      : notReady?.blocked
        ? notReady.note
        : null;
  if (unavailable) {
    context.view.replaceChildren(
      element(
        "section",
        { className: "state-panel" },
        element("h2", {}, "Creating Agents is not available"),
        unavailable === notReady?.note
          ? namespaceNote(notReady)
          : element("p", { role: "status" }, unavailable),
      ),
    );
    // Start over re-enters here from the form; keep focus on the page, not the document.
    if (document.activeElement === document.body && context.isCurrent()) {
      context.view.closest(".content")?.querySelector("h1")?.focus({ preventScroll: true });
    }
    return;
  }
  // A new form opens without a Preset: the reader applies one from Basics. A Preset the reader is
  // sent back to shows its variables there (finding 3122).
  renderAgentForm(context, {}, {}, {}, namespaceSecretOperateAnswer(context), returning);
}

// When replacement removes the focused control, fall back to the page heading
// (findings 1446, 2098). Leave focus alone if it moved elsewhere.
function focusAfterReplacement(context: CreateAgentContext, restore?: () => void) {
  if (document.activeElement !== document.body || !context.isCurrent()) {
    return;
  }
  restore?.();
  if (document.activeElement === document.body) {
    context.view.closest(".content")?.querySelector("h1")?.focus();
  }
}

// The Create Agent sections as tabs, with the Agent page's tab list markup and style (detail.mts).
// Every panel is already built, so Left/Right and Home/End select as they move focus, as the
// Workspace file tabs do. Hidden panels keep their fields: the form's state and validation span
// every tab, and a field the form reveals selects its tab.
function createAgentTabs(
  entries: readonly (readonly [string, string, HTMLElement])[],
  onSelect: (panel: HTMLElement) => void,
) {
  const tabs = entries.map(([id, label, panel]) => {
    const tab = button(label, () => select(panel), {
      id: `create-tab-${id}`,
      role: "tab",
      "aria-controls": `create-panel-${id}`,
    });
    panel.id = `create-panel-${id}`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tab.id);
    panel.addEventListener(REVEAL_FIELD, () => select(panel));
    return tab;
  });
  function select(shown: HTMLElement) {
    onSelect(shown);
    for (const [index, [, , panel]] of entries.entries()) {
      const tab = tabs[index];
      panel.hidden = panel !== shown;
      tab?.setAttribute("aria-selected", String(panel === shown));
      tab?.setAttribute("tabindex", panel === shown ? "0" : "-1");
      if (tab && panel === shown) {
        // At a phone width the strip scrolls sideways. The selected tab comes fully inside it,
        // so the strip's edge does not cut the tab's focus ring. Only the strip scrolls.
        const strip = tablist.getBoundingClientRect();
        const { left, right } = tab.getBoundingClientRect();
        tablist.scrollLeft +=
          Math.floor(Math.min(0, left - strip.left)) + Math.ceil(Math.max(0, right - strip.right));
      }
    }
  }
  const tablist = element(
    "div",
    {
      id: "create-agent-tabs",
      className: "agent-tabs",
      role: "tablist",
      "aria-label": "Create Agent sections",
    },
    ...tabs,
  );
  tablist.addEventListener("keydown", (event) => {
    const at = tabs.findIndex((tab) => tab === document.activeElement);
    const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[
      event.key
    ];
    if (at < 0 || next === undefined || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    event.preventDefault();
    const tab = tabs[(next + tabs.length) % tabs.length];
    tab?.click();
    tab?.focus();
  });
  const first = entries[0]?.[2];
  if (first) {
    select(first);
  }
  return tablist;
}

// A member's deploy gives the Agent access to each Secret and credential source it uses that the
// member may operate (RFC-0026), so the member finishes without an administrator.
const MEMBER_CREDENTIAL_ACCESS =
  "Deploying the new Agent gives it access to the Secrets and credential sources it uses.";
const MEMBER_GRANT_REFUSED =
  "The Agent was created as a draft. Deploy it from its page to give it access to its model and channel credentials.";
// The Installation read was refused and the Namespace's permission answer is unknown (its read
// failed), so whether this account may create Agents here is not known (finding 2110).
const PERMISSIONS_UNREAD =
  "Your permissions in this Namespace could not be checked, and Installation-wide capabilities are not readable with your access. Retry the permission check before creating an Agent.";
// This form saves channel bindings only from its Slack channel settings. A channel refusal that
// asks for a binding gets where to add one, as on the Agent page (findings 2494, 2506).
const CHANNEL_BINDING_FORM_REMEDY =
  "Select a Credential Source for each referenced Slack credential in the Slack editor or Slack credential bindings before creating the Agent.";
// A typed model key is saved as a new Secret, which Agent create then binds (finding 2492).
const NEW_SECRET_REFUSAL = `${NEW_SECRET_OPERATE_DENIED} Select Start over and use an existing Secret. ${NEW_SECRET_OPERATE_REMEDY}`;

// The readable Secrets this caller may not operate: each Create Agent Secret field, the Preset's
// existing Secret included, lists them disabled and never stages one, since Agent create, or a
// directory search, would answer 403 (finding 2469). Read when a field first needs it, and again
// after a permission reread, a refused create or an inline Secret create. A failed read keeps the
// last answer; before any answer it marks none.
function namespaceSecretOperateAnswer(context: CreateAgentContext) {
  return secretOperateAnswer(() =>
    context.request(`${namespacePath(context.namespaceId)}/permissions/secrets`),
  );
}

// What Create Agent knows of its Namespace: missing from a list the form read (kept for Start
// over, which renders from the same context), otherwise its status.
function createNamespaceState(context: CreateAgentContext) {
  return context.namespaceMissing ? NAMESPACE_MISSING : namespaceCreation(context.namespace);
}

// A Namespace that is not ready keeps its note on the start page and the form, so the first
// sign is never a refused Secret or submit (findings 1895, 1990).
function namespaceNote(notReady: { note: string }) {
  return statusBlock("warning", null, notReady.note, [], { role: "status" });
}

// Takes the not-ready note's place on an open form once its Namespace is ready (finding 2024).
function namespaceReadyNote() {
  return statusBlock(
    "success",
    null,
    "Namespace status: Ready. Agents created here can be deployed now.",
    [],
    { role: "status" },
  );
}

function renderAgentForm(
  context: CreateAgentContext,
  rendered: PresetLaunchSettings,
  presetOptions: PresetOptions = {},
  draft: Partial<CreateAgentDraft> = {},
  operateAnswer = namespaceSecretOperateAnswer(context),
  returning?: PresetReturn,
) {
  const { view, request, namespaceId } = context;
  let proxyFieldsForControls: ReturnType<typeof createNetworkProxyFields> | null = null;
  const secretsOperateDenied = operateAnswer.read;
  const secretContext = { ...context, secretsOperateDenied };
  // A recheck replaces it once the Namespace becomes ready (finding 2012).
  let notReady = createNamespaceState(context);
  let notReadyNote = notReady ? namespaceNote(notReady) : null;
  const agent: NonNullable<PresetLaunchSettings["agent"]> & { harnessAuth?: unknown } =
    rendered.agent ?? {};
  const workspaceFileNames = Object.keys(WORKSPACE_DEFAULTS);
  const initialWorkspaceFiles = isObject(agent.initialWorkspaceFiles)
    ? agent.initialWorkspaceFiles
    : {};
  const hasRenderableWorkspaceFiles =
    agent.initialWorkspaceFiles === undefined ||
    (isObject(agent.initialWorkspaceFiles) &&
      Object.keys(agent.initialWorkspaceFiles).every((filename) =>
        workspaceFileNames.includes(filename),
      ));
  let presetPluginApprovers: PluginApprovers | undefined;
  let presetCredentialSources: AgentCredentialSourceBinding[] | undefined;
  // Name the first field the form cannot use, so a Preset editor knows what to fix.
  const invalidField = (() => {
    if (agent.name !== undefined && typeof agent.name !== "string") {
      return "agent.name must be text";
    }
    if (
      agent.executionMode !== undefined &&
      agent.executionMode !== "embedded" &&
      agent.executionMode !== "dedicated"
    ) {
      return 'agent.executionMode must be "embedded" or "dedicated"';
    }
    if (agent.backendId != null && typeof agent.backendId !== "string") {
      return "agent.backendId must be text";
    }
    if (agent.plugins !== undefined && !isObject(agent.plugins)) {
      return "agent.plugins must be an object";
    }
    if (agent.pluginApprovers !== undefined) {
      const approvers = agent.pluginApprovers;
      if (
        !Array.isArray(approvers) ||
        !approvers.every(
          (entry: unknown): entry is PluginApprovers[number] =>
            isObject(entry) && typeof entry.channel === "string" && typeof entry.id === "string",
        )
      ) {
        return "agent.pluginApprovers must list objects with text channel and id";
      }
      presetPluginApprovers = approvers;
    }
    if (agent.credentialSources !== undefined) {
      const sources = agent.credentialSources;
      if (
        !Array.isArray(sources) ||
        !sources.every(
          (entry: unknown): entry is AgentCredentialSourceBinding =>
            isObject(entry) &&
            typeof entry.sourceId === "string" &&
            entry.sourceId.trim().length > 0 &&
            (entry.environment === undefined || typeof entry.environment === "string"),
        )
      ) {
        return "agent.credentialSources must list objects with text sourceId and optional text environment";
      }
      presetCredentialSources = sources.map(({ sourceId, environment }) => ({
        sourceId: sourceId.trim(),
        ...(environment !== undefined ? { environment } : {}),
      }));
    }
    if (!hasRenderableWorkspaceFiles) {
      return `agent.initialWorkspaceFiles must be an object with only ${workspaceFileNames.join(", ")}`;
    }
    if (
      rendered.configuration?.secretBindings !== undefined &&
      !isObject(rendered.configuration.secretBindings)
    ) {
      return "configuration.secretBindings must be an object";
    }
    return undefined;
  })();
  if (invalidField) {
    throw new Error(
      `Rendered Preset contains invalid Agent fields or credential bindings: ${invalidField}. Check the variables you entered, or ask a Preset editor to fix the template.`,
    );
  }
  const auth = responseFields(agent.harnessAuth);
  const method = auth.method;
  const keyMethod = method === "api_key" || method === "codex_pat" ? method : undefined;
  let passwordAuth = Object.hasOwn(auth, "secret");
  const authDefault = keyMethod && Object.keys(auth).length === 1 ? keyMethod : undefined;
  let binding: HarnessAuthBinding | undefined;
  if (passwordAuth) {
    if (
      !keyMethod ||
      typeof auth.secret !== "string" ||
      Object.keys(auth).some((key) => key !== "method" && key !== "secret")
    ) {
      throw new Error("Rendered Preset contains invalid password authentication.");
    }
  } else if (method === "runtime") {
    binding = { method };
  } else if (method === "credential_source") {
    if (
      typeof auth.sourceId !== "string" ||
      !auth.sourceId ||
      Object.keys(auth).some((key) => key !== "method" && key !== "sourceId")
    ) {
      throw new Error("Rendered Preset contains an invalid model Credential Source.");
    }
    binding = { method, sourceId: auth.sourceId };
  } else if (!authDefault && agent.harnessAuth != null) {
    const { kind, id, namespaceId: sourceNamespace } = responseFields(auth.source);
    if (sourceNamespace === namespaceId && typeof id === "string" && id && keyMethod) {
      if (kind === "secret") {
        binding = selectedHarnessAuth(keyMethod, { kind, id, namespaceId });
      } else if (kind === "service_account" && keyMethod === "codex_pat") {
        binding = { method: keyMethod, source: { kind, id, namespaceId } };
      }
    }
    if (!binding) {
      throw new Error(
        "Rendered Preset contains an invalid authentication source for this Namespace.",
      );
    }
  }
  const presetModelSource =
    binding?.method === "credential_source"
      ? { kind: "credential_source" as const, namespaceId, id: binding.sourceId }
      : undefined;
  const boundSource =
    presetModelSource ?? (binding && "source" in binding ? binding.source : undefined);
  const hasBoundModelCredential = boundSource !== undefined;
  const presetModelSecret = presetOptions.modelSecret;
  const presetExistingSecret =
    presetModelSecret?.kind === "existing" ? presetModelSecret.secret : undefined;
  if (
    presetExistingSecret &&
    (presetExistingSecret.namespaceId !== namespaceId ||
      presetExistingSecret.ref?.kind !== "secret" ||
      presetExistingSecret.ref.namespaceId !== namespaceId ||
      presetExistingSecret.ref.id !== presetExistingSecret.id ||
      boundSource?.kind !== "secret" ||
      boundSource.namespaceId !== namespaceId ||
      boundSource.id !== presetExistingSecret.id)
  ) {
    throw new Error("Rendered Preset selected a Secret outside this Namespace.");
  }

  const formId = "create-agent-form";
  // No maxlength: it counts UTF-16 code units, so an emoji would count twice. The API
  // counts characters (code points), and so does namespaceNameProblem.
  const name = element("input", {
    id: "agent-name",
    name: "name",
    required: "",
    "data-trim": "",
    autocomplete: "off",
  });
  // The API's Name rule: length and control characters, checked before any write, so a
  // refused name never leaves a saved Configuration behind (finding 2340).
  const checkName = () => name.setCustomValidity(namespaceNameProblem(name.value));
  // A name the API refused as taken is marked under the field, which takes focus once the form
  // enables it again; editing the name clears the mark (finding 2420). The refusal line keeps
  // the API's sentence and request ID. The API decides on every submit, so a marked name is not
  // refused locally.
  let nameTakenMarked = false;
  let focusTakenName = false;
  const markNameTaken = () => {
    nameTakenMarked = true;
    focusTakenName = true;
    setFieldError(name, AGENT_NAME_TAKEN_FIELD);
  };
  const dedicatedOption = element("option", { value: "dedicated" }, "Dedicated");
  const embeddedOption = element("option", { value: "embedded" }, "Embedded");
  const mode = element("select", { id: "execution-mode" }, dedicatedOption, embeddedOption);
  const codexOption = element("option", { value: "codex" }, "Codex");
  const harness = element(
    "select",
    { id: "agent-harness", "aria-describedby": "agent-harness-hint" },
    codexOption,
    element("option", { value: "openclaw" }, "OpenClaw"),
  );
  const harnessHint = element("p", { id: "agent-harness-hint", className: "hint" });
  const nativeHarnessWarning = statusBlock(
    "warning",
    null,
    "Experimental: Dedicated OpenClaw requires a runtime build with native worker-inference support. Released OpenClaw images may not include it yet.",
    [],
    { role: "status", hidden: true },
  );
  // The Installation reports native worker support only when it can admit dedicated OpenClaw:
  // the runtime supports native workers and a Sandbox Driver can provision them (finding 1608).
  // Its absence does not say whether Embedded remains: any selected Sandbox Driver refuses
  // Embedded execution, so the copy names Codex and the condition (finding 1612).
  const nativeWorkersUnavailable = statusBlock("danger", null, NATIVE_WORKERS_UNAVAILABLE, [], {
    hidden: true,
  });
  // The Installation lists the OpenClaw execution modes admission accepts (#2670). When the
  // selected mode is not one of them, say so here and keep Create disabled, before any write.
  const openclawModeUnavailable = statusBlock("danger", null, null, [], { hidden: true });
  const selectedModeUnavailable = () =>
    !nativeWorkersUnavailable.hidden || !openclawModeUnavailable.hidden;
  // Invalid JSON is reported under the field, never by the browser's bubble (finding 1903).
  const configuration = element("textarea", {
    id: "configuration-json",
    name: "configuration",
    "aria-required": "true",
    rows: "18",
    className: "configuration-editor",
    spellcheck: "false",
    "aria-describedby": "configuration-json-hint",
  });
  const configurationError = fieldError(configuration);
  let catalogErrorMessage: string | undefined;
  const initialModel =
    modelPrimaryValue(configuredModelSelection(rendered.configuration?.values)) ?? undefined;
  if (initialModel !== undefined && typeof initialModel !== "string") {
    throw new Error(
      "This Preset's primary model must be text. Choose another Preset, or ask a Preset editor to fix the template.",
    );
  }
  const nativeProvider = element(
    "select",
    { id: "model-provider" },
    element("option", { value: "openai" }, "OpenAI"),
    element("option", { value: "anthropic" }, "Anthropic"),
  );
  nativeProvider.value = initialModel?.startsWith("anthropic/") ? "anthropic" : "openai";
  const modelChoices = (provider = nativeProvider.value) =>
    provider === "anthropic" ? MODEL_CHOICES.anthropic : MODEL_CHOICES.openai;
  const useModelChoices = !binding && typeof initialModel !== "string";
  const model = element("input", {
    id: useModelChoices ? "agent-model-manual" : "agent-model",
    required: !useModelChoices,
    autocomplete: "off",
    pattern: "\\S+",
  });
  model.value = initialModel?.split("/").slice(1).join("/") || "";
  const apiKey = element("input", {
    id: "provider-api-key",
    type: "password",
    required: Boolean(passwordAuth),
    autocomplete: "off",
    spellcheck: "false",
  });
  const apiKeyOption = element("option", { value: "api_key" }, "OpenAI API key");
  const patOption = element("option", { value: "codex_pat" }, "Service Accounts");
  const oauthOption = element(
    "option",
    { value: "credential_source" },
    "ChatGPT OAuth (Experimental)",
  );
  const authMethod = element(
    "select",
    { id: "agent-auth-method" },
    apiKeyOption,
    patOption,
    oauthOption,
  );
  authMethod.value = keyMethod ?? binding?.method ?? "api_key";
  const usesCodexLogin = () =>
    (binding?.method ?? authMethod.value) === "codex_pat" ||
    (!binding && authMethod.value === "credential_source");
  if (passwordAuth && typeof auth.secret === "string") {
    apiKey.value = auth.secret;
    delete auth.secret;
    // The retained template must not turn a cleared password into an invalid saved binding.
    delete agent.harnessAuth;
  }
  // A refused create can resume using the Source that attempt saved.
  let savedCredentialSource = draft.savedCredentialSource;
  let modelCredentialSource = draft.modelCredentialSource;
  let modelCredentialSecret = draft.modelCredentialSecret;
  const authMethodField = field("Authentication method", authMethod);
  const credentialLabel = element("label", { for: apiKey.id }, "API key");
  const credentialHelp = element("p", { className: "hint", id: "provider-credential-help" });

  apiKey.setAttribute("aria-describedby", credentialHelp.id);
  let manualModel = !useModelChoices;
  let nativeCodexEntry = draft.nativeCodexEntry;
  let pendingModelSettings = draft.pendingModelSettings;
  let pendingPrimaryModel = draft.pendingPrimaryModel;
  let pendingModelSelections = draft.pendingModelSelections;
  const modelSelections = (values: Record<string, unknown>) => {
    const agents = objectFields(values.agents);
    return {
      defaults: isObject(agents.defaults) ? { model: agents.defaults.model } : agents.defaults,
      entries: isObject(agents.entries)
        ? Object.fromEntries(
            Object.entries(agents.entries).map(([id, entry]): [string, unknown] => [
              id,
              isObject(entry) ? { model: entry.model } : entry,
            ]),
          )
        : agents.entries,
    };
  };
  function retainPendingModel(values: Record<string, unknown>) {
    if (pendingModelSelections && !sameValue(pendingModelSelections, modelSelections(values))) {
      pendingModelSettings = undefined;
      pendingPrimaryModel = undefined;
      pendingModelSelections = undefined;
    }
  }
  const modelChoice = element(
    "select",
    { id: "agent-model" },
    element("option", { value: "" }, "Choose a model"),
    ...modelChoices().map((id) => element("option", { value: id }, id)),
  );
  const toggleModel = button("Enter model ID manually", () => {
    const values = readModelConfiguration();
    if (manualModel) {
      if (!resetModelChoices(false, model.value, values)) {
        return;
      }
    } else {
      if (values === "invalid-allow" || !canMergeModelCatalog(values, model.value)) {
        return;
      }
      manualModel = true;
      modelChoice.value = "";
      updateModelConfiguration(false, values);
      updateControls();
    }
    if (values === "number-range") {
      focusConfiguration();
    } else {
      (manualModel ? model : modelChoice).focus();
    }
  });
  const modelField = field("Model ID", model, "Enter a model ID available to this credential.");
  const choiceField = field(
    "Model",
    modelChoice,
    "Choose a model your credential can access, or enter another model ID manually.",
  );
  const modelSection = element(
    "section",
    { className: "model-selection" },
    ...(useModelChoices ? [choiceField, toggleModel] : []),
    modelField,
  );
  type ModelTextControl = typeof model | typeof configuration;
  const controlsWithEdits = new Set<ModelTextControl>();
  let modelHistory: "edited" | "discarded" | undefined;
  function isModelField(target: EventTarget | null): target is ModelTextControl {
    return target === model || target === configuration;
  }
  function setModelFieldValue(control: ModelTextControl, value: string) {
    if (control.value === value) {
      return;
    }
    const parent = control.parentNode;
    if (!parent || !controlsWithEdits.delete(control)) {
      control.value = value;
      return;
    }
    // Assigning to .value leaves native Undo able to replay edits against unrelated text.
    // Detach the edited control to clear that history while keeping its listeners and label.
    if (modelHistory) {
      modelHistory = "discarded";
    }
    const next = control.nextSibling;
    const wasFocused = document.activeElement === control;
    control.remove();
    control.value = value;
    parent.insertBefore(control, next);
    if (wasFocused) {
      control.focus({ preventScroll: true });
    }
  }
  function resetModelChoices(
    resetTransport = false,
    selectedModel = "",
    values = readModelConfiguration(),
  ) {
    const nextModel = modelChoices().includes(selectedModel) ? selectedModel : "";
    if (values === "invalid-allow" || !canMergeModelCatalog(values, nextModel, resetTransport)) {
      return false;
    }
    manualModel = !useModelChoices;
    setModelFieldValue(model, nextModel);
    modelChoice.replaceChildren(
      element("option", { value: "" }, "Choose a model"),
      ...modelChoices().map((id) => element("option", { value: id }, id)),
    );
    modelChoice.value = model.value;
    updateModelConfiguration(resetTransport, values);
    updateControls();
    return true;
  }
  if (useModelChoices) {
    modelChoice.addEventListener("change", () => {
      const values = readModelConfiguration();
      if (values === "invalid-allow" || !canMergeModelCatalog(values, modelChoice.value)) {
        // The native select has already changed; keep the last applied choice visible.
        modelChoice.value = model.value;
        return;
      }
      manualModel = false;
      setModelFieldValue(model, modelChoice.value);
      updateModelConfiguration(false, values);
    });
  }
  const modelCredentialPicker = createSecretReferenceField({
    context: secretContext,
    id: "provider-credential-secret",
    label: "Model credential Secret",
    getCurrentSource: () => modelCredentialSource,
    onPendingChange: () => updateControls(),
    onSecretSelected(secret) {
      edited = true;
      modelCredentialSource = secret.ref;
      modelCredentialSecret = secret;
      resetPluginDiscovery();
      feedback.textContent = "";
    },
    createSecretName: () => {
      const agentName = name.value.trim();
      return `${agentName || "Agent"} model credential`;
    },
    createDialogTitle: "Create model credential Secret",
    metadataLabel: "View model credential Secret metadata",
    noSecretLabel: "Choose a model credential Secret",
    stagedHint: "Secret selected. Create Agent binds it.",
    required: !binding && !passwordAuth,
    disabled: Boolean(binding || passwordAuth),
  });
  const modelCredentialField = modelCredentialPicker.field;
  const modelSourcePicker = createCredentialSourcePicker(context, {
    ...modelCredentialSourceSelection,
    id: "agent-model-credential",
    label: "Model credential",
    addNew: {
      label: "Add new credential…",
      initial: draft.inputs?.modelCredentialChoice === "new",
    },
    initial:
      draft.inputs?.modelCredentialChoice !== "new" &&
      modelCredentialSource?.kind === "credential_source"
        ? modelCredentialSource
        : null,
    onChange(source) {
      edited = true;
      apiKey.value = "";
      modelCredentialSource = source;
      modelCredentialSecret = source;
      resetPluginDiscovery();
      feedback.textContent = "";
      updateControls();
    },
  });
  const modelSourceHint = element("p", { className: "hint", hidden: true });
  // The picker owns validation and reports an accepted choice above. Searching its list
  // must not clear the field's validity or mark the draft as edited.
  for (const event of ["input", "change"]) {
    modelCredentialField.addEventListener(event, (search) => search.stopPropagation());
  }
  let secretNameConflict: string | null = null;
  const secretConflictMessage = element("p", { className: "status-body" });
  const ownsSecretRecovery = () =>
    passwordAuth &&
    !binding &&
    ["api_key", "codex_pat"].includes(authMethod.value) &&
    !savedSecret &&
    !usesManagedStatic();
  function clearSecretConflictFeedback() {
    secretNameConflict = null;
    secretConflictMessage.textContent = "";
    secretConflictRecovery.hidden = true;
  }
  function clearSecretRecovery() {
    clearSecretConflictFeedback();
    alternateSecretField.hidden = true;
    alternateSecretName.value = "";
    alternateSecretName.required = false;
    alternateSecretName.setCustomValidity("");
  }
  const alternateSecretName = element("input", {
    id: "alternate-model-secret-name",
    autocomplete: "off",
    "data-trim": "",
  });
  const alternateSecretField = field("New Secret name", alternateSecretName);
  alternateSecretField.hidden = true;
  const requestedModelSecretName = () =>
    (alternateSecretField.hidden ? name.value : alternateSecretName.value).trim();
  function clearSupersededSecretConflict() {
    if (secretNameConflict !== null && secretNameConflict !== requestedModelSecretName()) {
      clearSecretConflictFeedback();
    }
  }
  const chooseExistingSecret = button("Choose existing Secret", () => {
    if (pending || outcomeUnknown || !ownsSecretRecovery() || !secretNameConflict) {
      return;
    }
    passwordAuth = false;
    newCredentialHelp.textContent = "Choose the Secret to use when this Agent runs.";
    operateAnswer.reset();
    apiKey.value = "";
    resetPluginDiscovery();
    clearSecretRecovery();
    feedback.textContent =
      "Choose an existing model credential Secret, then select Create Agent. Your other draft fields are unchanged.";
    updateControls();
    revealField(modelCredentialField);
    modelCredentialField.querySelector("input")?.focus();
  });
  const chooseAlternateName = button("Use another Secret name", () => {
    if (pending || outcomeUnknown || !ownsSecretRecovery() || !secretNameConflict) {
      return;
    }
    alternateSecretField.hidden = false;
    alternateSecretName.required = true;
    revealField(alternateSecretName);
    alternateSecretName.focus();
  });
  const secretConflictRecovery = statusBlock(
    "warning",
    null,
    secretConflictMessage,
    [chooseExistingSecret, chooseAlternateName],
    { id: "model-secret-conflict", hidden: true },
  );
  const oauthLogin = createDeviceLogin({
    context,
    initial: draft.oauthLogin,
    hint: "Sign in for this dedicated Codex Agent. The same saved login supports plugin browsing before deployment and when editing later versions.",
    onChange(source) {
      if (authMethod.value === "credential_source" && modelSourcePicker.creating) {
        modelCredentialSource = source;
        modelCredentialSecret = source;
        resetPluginDiscovery();
        updateControls();
      }
    },
  });
  const newCredentialHelp = element(
    "p",
    { className: "hint" },
    passwordAuth
      ? "Stored as a Secret for this Agent. Credentials are never included in Configuration JSON."
      : "Choose an existing Secret or select Credential Source to enroll a service account token.",
  );
  const transientCredentialField = element(
    "div",
    { className: "form-field" },
    credentialLabel,
    apiKey,
    credentialHelp,
    newCredentialHelp,
  );
  const savePatForDiscovery = button("Save service account token", () => {
    void savePatSource();
  });
  savePatForDiscovery.hidden = true;
  transientCredentialField.append(savePatForDiscovery);
  const authSection = element(
    "fieldset",
    { className: "harness-auth-fields" },
    element("legend", {}, "Model provider"),
    field("Provider", nativeProvider),
    field("Harness", harness),
    harnessHint,
    nativeHarnessWarning,
    nativeWorkersUnavailable,
    openclawModeUnavailable,
    binding
      ? element("p", {}, `Preset authentication: ${harnessAuthDescription(binding)}`)
      : authMethodField,
    binding
      ? element(
          "p",
          { className: "hint" },
          hasBoundModelCredential
            ? "This Preset's saved credential and provider are fixed. Start without a Preset to use a different provider."
            : "This Preset's saved authentication source is preserved.",
        )
      : modelSourcePicker.field,
    modelSourceHint,
    ...(!binding
      ? [
          modelCredentialField,
          oauthLogin.section,
          transientCredentialField,
          secretConflictRecovery,
          alternateSecretField,
        ]
      : []),
    modelSection,
  );
  name.value = typeof agent.name === "string" ? agent.name : "";
  mode.value = agent.executionMode === "embedded" ? "embedded" : "dedicated";
  // Partial Presets keep the form default until they select a model Harness.
  harness.value =
    configuredHarnessId(rendered.configuration?.values) ??
    (mode.value === "dedicated" ? "codex" : "openclaw");
  if (usesCodexLogin()) {
    nativeProvider.value = "openai";
    harness.value = "codex";
    mode.value = "dedicated";
  } else if (nativeProvider.value === "anthropic" || binding?.method === "runtime") {
    harness.value = "openclaw";
    mode.value = "embedded";
  }
  if (harness.value === "codex") {
    mode.value = "dedicated";
  }
  const currentTemplate = () =>
    JSON.stringify(
      configurationTemplate(harness.value, nativeProvider.value, model.value.trim()),
      null,
      2,
    );
  configuration.value =
    rendered.configuration?.values === undefined
      ? currentTemplate()
      : JSON.stringify(rendered.configuration.values, null, 2);
  let edited = draft.edited ?? false;
  const confirmDiscard = () => !edited || window.confirm("Discard your edited launch settings?");
  const reset = button("Reset template", () => {
    if (!confirmDiscard()) {
      return;
    }
    pendingModelSettings = undefined;
    pendingPrimaryModel = undefined;
    pendingModelSelections = undefined;
    nativeCodexEntry = undefined;
    setModelFieldValue(configuration, currentTemplate());
    configurationError.clear();
    feedback.textContent = "";
    renderChannelEditor();
  });
  function pluginIdsValid(ids: unknown) {
    return ids === undefined || (isArray(ids) && ids.every((id) => typeof id === "string"));
  }
  function readModelConfiguration(
    targetHarness = harness.value,
  ): Record<string, unknown> | "invalid-json" | "number-range" | "invalid-allow" {
    const diagnostic = jsonObjectDiagnostic(configuration.value);
    const values = parseObject(
      configuration,
      diagnostic.kind === "number-range" ? configurationError : undefined,
      diagnostic,
    );
    // Keep the existing control transitions for invalid JSON; only the merge is skipped.
    if (values === undefined) {
      return diagnostic.kind === "number-range" ? "number-range" : "invalid-json";
    }
    // Codex controls require a valid allowlist when supplied; other Harness drafts stay editable.
    if (targetHarness !== "codex" || !Object.hasOwn(objectFields(values.plugins), "allow")) {
      return values;
    }
    const allow = objectFields(values.plugins).allow;
    if (pluginIdsValid(allow)) {
      return values;
    }
    configurationError.show("Set plugins.allow to an array of strings, or remove the field.");
    focusConfiguration();
    return "invalid-allow";
  }
  function canMergeModelCatalog(
    values: ReturnType<typeof readModelConfiguration>,
    selectedModel: string,
    resetTransport = false,
  ): boolean {
    // Transport replacement and clearing a selection do not read the existing catalog.
    if (typeof values === "string" || resetTransport || !selectedModel.trim()) {
      return true;
    }
    const providerId = harness.value === "codex" ? "codex" : nativeProvider.value;
    const catalog = objectFields(
      objectFields(objectFields(values.models).providers)[providerId],
    ).models;
    if (
      catalog === undefined ||
      (isArray(catalog) &&
        catalog.every((entry) => isObject(entry) && typeof entry.id === "string"))
    ) {
      return true;
    }
    catalogErrorMessage = `Set models.providers.${providerId}.models to an array of model objects with an id, or remove the field.`;
    configurationError.show(catalogErrorMessage);
    focusConfiguration();
    return false;
  }
  function dedicatedCodexEntry(entry: Record<string, unknown>) {
    const defaults = objectFields(
      objectFields(defaultCodexPreset.template.configuration.values.plugins.entries.codex.config)
        .appServer,
    );
    // Leave malformed draft containers visible for repair.
    const config = entry.config;
    if (config !== undefined && !isObject(config)) {
      return entry;
    }
    const server = config?.appServer;
    if (server !== undefined && !isObject(server)) {
      return entry;
    }
    return {
      ...entry,
      config: {
        ...config,
        appServer: {
          ...defaults,
          ...server,
          transport: defaults.transport,
          url: defaults.url,
          authToken: defaults.authToken,
        },
      },
    };
  }
  // Only remove transport that the form supplied. A changed or deleted entry belongs to the draft.
  function restoreNativeCodexEntry(entries: Record<string, unknown>) {
    const restore =
      nativeCodexEntry && sameValue(entries.codex, dedicatedCodexEntry(nativeCodexEntry));
    if (restore) {
      entries.codex = nativeCodexEntry;
    }
    nativeCodexEntry = undefined;
    return restore;
  }
  function updateModelConfiguration(resetTransport = false, values = readModelConfiguration()) {
    if (typeof values === "string" || !canMergeModelCatalog(values, model.value, resetTransport)) {
      return;
    }
    retainPendingModel(values);
    const next = configurationTemplate(harness.value, nativeProvider.value, model.value.trim());
    const agents = objectFields(values.agents);
    const defaults = objectFields(agents.defaults);
    const models = objectFields(values.models);
    const plugins = objectFields(values.plugins);
    const pluginEntries = objectFields(plugins.entries);
    const previous = defaults.model;
    const previousModel = modelPrimary(configuredModelSelection(values)) ?? pendingPrimaryModel;
    const modelSettings = spreadFields(defaults.models);
    const selectedModel = next.agents?.defaults.model;
    const selectedSettings = {
      ...(((selectedModel && modelSettings[selectedModel]) ||
        (previousModel && modelSettings[previousModel]) ||
        pendingModelSettings) ??
        {}),
      ...(selectedModel ? next.agents?.defaults.models[selectedModel] : {}),
    };
    pendingModelSettings = selectedModel ? undefined : selectedSettings;
    const nextModel =
      typeof previous === "object" && previous !== null
        ? { ...previous, primary: selectedModel }
        : selectedModel;
    // OCC requires one primary across the roster. Keep explicit selections in step with
    // the edited primary, without materializing inherited selections or losing local policy.
    const entries = agents.entries;
    const defaultPrimary = modelPrimary(previous);
    // Only a shared, qualified primary is a bulk-edit basis. Pending state comes from
    // clearing this control; a JSON selection edit revokes it before reading new selections.
    const sharedPrimary =
      typeof previousModel === "string" &&
      previousModel.includes("/") &&
      !previousModel.startsWith("/") &&
      !previousModel.endsWith("/") &&
      (previous === undefined ||
        defaultPrimary === previousModel ||
        (defaultPrimary === undefined && pendingPrimaryModel === previousModel)) &&
      (entries === undefined ||
        (isObject(entries) &&
          Object.values(entries).every(
            (entry) =>
              isObject(entry) &&
              (entry.model === undefined
                ? defaultPrimary === previousModel || pendingPrimaryModel === previousModel
                : modelPrimary(entry.model) === previousModel),
          )));
    const nextEntries =
      selectedModel && sharedPrimary && isObject(entries)
        ? Object.fromEntries(
            Object.entries(entries).map(([id, entry]): [string, unknown] => {
              if (!isObject(entry)) {
                return [id, entry];
              }
              const selection = entry.model;
              const localPolicy = isObject(entry.models)
                ? (entry.models[selectedModel] ??
                  (previousModel ? entry.models[previousModel] : undefined))
                : undefined;
              return [
                id,
                {
                  ...entry,
                  ...(selection === undefined
                    ? {}
                    : {
                        model:
                          typeof selection === "string"
                            ? selectedModel
                            : { ...(selection ?? {}), primary: selectedModel },
                      }),
                  ...(isObject(localPolicy)
                    ? {
                        models: {
                          ...(entry.models ?? {}),
                          [selectedModel]: {
                            ...localPolicy,
                            ...next.agents?.defaults.models[selectedModel],
                          },
                        },
                      }
                    : {}),
                },
              ];
            }),
          )
        : entries;
    const selections = [
      nextModel,
      ...(isObject(nextEntries)
        ? Object.values(nextEntries).map((entry) => objectFields(entry).model)
        : []),
    ];
    const referencedModels = new Set(
      selections.flatMap((selection) =>
        typeof selection === "string"
          ? [selection]
          : [
              modelPrimary(selection),
              ...(isObject(selection) && isArray(selection.fallbacks) ? selection.fallbacks : []),
            ],
      ),
    );
    if (previousModel && !referencedModels.has(previousModel)) {
      delete modelSettings[previousModel];
      if (nextEntries !== entries) {
        for (const entry of Object.values(objectFields(nextEntries))) {
          if (isObject(entry) && isObject(entry.models)) {
            delete entry.models[previousModel];
          }
        }
      }
    }
    values.agents = {
      ...(values.agents ?? {}),
      ...(nextEntries === undefined ? {} : { entries: nextEntries }),
      defaults: {
        ...(agents.defaults ?? {}),
        model: nextModel,
        models: {
          ...modelSettings,
          ...(selectedModel ? { [selectedModel]: selectedSettings } : {}),
        },
      },
    };
    const providers = spreadFields(models.providers);
    const previousId =
      typeof previousModel === "string"
        ? previousModel.slice(previousModel.indexOf("/") + 1)
        : undefined;
    // Keep transport and model metadata while no model is selected.
    pendingPrimaryModel = !selectedModel && sharedPrimary ? previousModel : undefined;
    if (resetTransport) {
      delete providers.openai;
      delete providers.anthropic;
      delete providers.codex;
      Object.assign(providers, next.models?.providers);
    } else if (selectedModel) {
      const providerId = harness.value === "codex" ? "codex" : nativeProvider.value;
      const templateProvider = next.models?.providers[providerId];
      const provider = providers[providerId] ?? templateProvider;
      const existingProvider = objectFields(provider);
      const existingModels = isArray(existingProvider.models) ? existingProvider.models : [];
      const selectedId = model.value.trim();
      const retainPrevious = referencedModels.has(`${providerId}/${previousId}`);
      const namesModel = (entry: unknown, id: string | undefined) =>
        isObject(entry) && (entry.id === id || entry.id === `${providerId}/${id}`);
      if (!existingModels.some((entry) => namesModel(entry, selectedId))) {
        const previousEntry = existingModels
          .filter(isObject)
          .find((entry) => namesModel(entry, previousId));
        const selectedEntry = {
          ...(previousEntry ?? templateProvider?.models[0]),
          id: selectedId,
          name:
            previousEntry?.name && previousEntry.name !== previousId
              ? previousEntry.name
              : selectedId,
        };
        providers[providerId] = {
          ...(provider ?? {}),
          models:
            previousEntry && !retainPrevious
              ? existingModels.map((entry) => (entry === previousEntry ? selectedEntry : entry))
              : [...existingModels, selectedEntry],
        };
      } else {
        providers[providerId] = {
          ...(provider ?? {}),
          models: existingModels.filter(
            (entry) =>
              !namesModel(entry, previousId) || namesModel(entry, selectedId) || retainPrevious,
          ),
        };
      }
    }
    values.models = { ...(values.models ?? {}), providers };
    const codex = pluginEntries.codex;
    const disabled = isObject(codex) && codex.enabled === false;
    if (next.plugins) {
      // An unfinished JSON edit can change the selector without ending the projection.
      if (!nativeCodexEntry) {
        if (resetTransport && pluginHarness === "openclaw" && disabled) {
          nativeCodexEntry = codex;
        }
        const entry = disabled ? dedicatedCodexEntry(codex) : next.plugins.entries.codex;
        values.plugins = {
          ...(values.plugins ?? {}),
          entries: { ...(plugins.entries ?? {}), codex: resetTransport ? entry : (codex ?? entry) },
        };
      }
    } else if (nativeCodexEntry) {
      restoreNativeCodexEntry(pluginEntries);
    } else if (resetTransport && pluginHarness === "codex" && codex && !disabled) {
      delete pluginEntries.codex;
    }
    setModelFieldValue(configuration, JSON.stringify(values, null, 2));
    // Read the written selections: omitted primaries and -0 must match subsequent draft reads.
    // Unrelated JSON edits keep provenance; changed selections cannot borrow clear-state trust.
    const writtenValues = !selectedModel && sharedPrimary ? parseObject(configuration) : undefined;
    pendingModelSelections = writtenValues ? modelSelections(writtenValues) : undefined;
    // Clear only our catalog remedy; other validation shares this field-error node.
    // Clearing the model alone retains its catalog, including any reported invalid list.
    if (
      (resetTransport || selectedModel) &&
      catalogErrorMessage !== undefined &&
      configurationError.node.textContent === catalogErrorMessage
    ) {
      configurationError.clear();
      catalogErrorMessage = undefined;
    }
    configuration.setCustomValidity("");
    feedback.textContent = "";
    renderChannelEditor();
  }
  function clearModelCredential() {
    clearSecretRecovery();
    apiKey.value = "";
    modelCredentialSource = null;
    modelCredentialSecret = undefined;
    modelCredentialPicker.resetSelection();
    modelSourcePicker.reset();
  }
  nativeProvider.addEventListener("change", () => {
    // Operator-managed Presets retain the embedded harness required by their fixed binding.
    const targetHarness =
      nativeProvider.value === "anthropic" || binding?.method === "runtime" ? "openclaw" : "codex";
    const values = readModelConfiguration(targetHarness);
    if (values === "invalid-allow") {
      // The native select changed before preflight; retain the last applied provider.
      nativeProvider.value = appliedProvider;
      return;
    }
    appliedProvider = nativeProvider.value;
    harness.value = targetHarness;
    mode.value = harness.value === "codex" ? "dedicated" : "embedded";
    // A provider change must not send the previous provider's key to a different service.
    clearModelCredential();
    if (!binding) {
      authMethod.value = "api_key";
      resetModelChoices(true, "", values);
    } else {
      updateModelConfiguration(true, values);
    }
  });
  authMethod.addEventListener("change", () => {
    clearModelCredential();
    if (!resetModelChoices()) {
      // The authentication choice still applies when the Configuration merge is blocked.
      updateControls();
    }
  });
  model.addEventListener("change", () => updateModelConfiguration());
  harness.addEventListener("change", () => {
    const values = readModelConfiguration();
    if (values === "invalid-allow") {
      // Only the Codex choice refuses a malformed allowlist.
      harness.value = "openclaw";
      return;
    }
    // Embedded is OpenClaw's default because dedicated OpenClaw needs a provisioning
    // Sandbox Driver; operators opt into it through Execution mode. An Installation that
    // refuses Embedded preselects Dedicated when it accepts that (#2670).
    mode.value = harness.value === "codex" ? "dedicated" : defaultOpenClawMode();
    modeDefaulted = true;
    // Service account tokens cannot authenticate OpenClaw; require a new API key.
    if (
      !binding &&
      harness.value === "openclaw" &&
      ["codex_pat", "credential_source"].includes(authMethod.value)
    ) {
      authMethod.value = "api_key";
      clearModelCredential();
      resetModelChoices(true, "", values);
    } else {
      if (modelCredentialSource?.kind === "credential_source") {
        clearModelCredential();
      }
      updateModelConfiguration(true, values);
    }
    updateControls();
  });
  mode.addEventListener("change", () => {
    modeDefaulted = false;
    const previousHarness = harness.value;
    if (mode.value === "embedded") {
      harness.value = "openclaw";
      if (modelCredentialSource?.kind === "credential_source") {
        clearModelCredential();
      }
    }
    // Topology alone does not change the model policy or provider transport.
    if (harness.value !== previousHarness) {
      updateModelConfiguration(true);
    } else {
      renderChannelEditor();
    }
    updateControls();
  });
  configuration.addEventListener("input", () => {
    const previousProvider = nativeProvider.value;
    const previousHarness = harness.value;
    configurationError.clear();
    feedback.textContent = "";
    const values = parseObject(configuration);
    if (values) {
      retainPendingModel(values);
    }
    // A cleared Model ID stays cleared until the JSON changes a model selection: a roster entry
    // still names the previous primary, but the defaults no longer select it (finding 2342).
    const selected = pendingModelSelections ? undefined : configuredModelSelection(values);
    const ref = modelPrimary(selected);
    const selectedHarness = values && configuredHarnessId(values);
    if (typeof ref === "string" && selectedHarness) {
      if (selectedHarness === "openclaw" && nativeCodexEntry) {
        if (restoreNativeCodexEntry(objectFields(objectFields(values?.plugins).entries))) {
          setModelFieldValue(configuration, JSON.stringify(values, null, 2));
        }
      }
      harness.value = selectedHarness;
      if (selectedHarness === "codex") {
        mode.value = "dedicated";
      }
    }
    if (typeof ref === "string" && /^(openai|anthropic|codex)\//.test(ref)) {
      if (!savedSecret && !savedCredentialSource && !hasBoundModelCredential) {
        const selectedProvider = ref.startsWith("anthropic/") ? "anthropic" : "openai";
        if (
          !binding &&
          (selectedProvider !== nativeProvider.value ||
            (harness.value === "openclaw" && authMethod.value === "codex_pat"))
        ) {
          authMethod.value = "api_key";
          clearModelCredential();
        }
        nativeProvider.value = selectedProvider;
        appliedProvider = selectedProvider;
        if (selectedProvider === "anthropic") {
          harness.value = "openclaw";
          mode.value = "embedded";
        }
      }
      setModelFieldValue(model, ref.slice(ref.indexOf("/") + 1));
      if (useModelChoices) {
        manualModel = true;
        modelChoice.value = "";
      }
    }
    if (previousProvider !== nativeProvider.value || previousHarness !== harness.value) {
      resetPluginDiscovery();
    }
    renderChannelEditor();
  });

  const plugins = element("textarea", { id: "agent-plugins", rows: "4", spellcheck: "false" });
  plugins.value = JSON.stringify(agent.plugins ?? {}, null, 2);
  const pluginsError = fieldError(plugins);
  plugins.addEventListener("input", pluginsError.clear);
  let pluginDiscoveryCredential: "none" | "required" | null = null;
  let catalogUnavailable = false;
  let pluginSlots: readonly AgentPluginCredentialSlot[] = [];
  let pluginConnectionNotice:
    { pluginId: string; slotId: string; message: string; retry?: boolean } | undefined;
  let pluginHarness = harness.value;
  let installationCapabilities: InstallationCapabilities | undefined;
  // Codex serves curated plugins only to ChatGPT logins; API-key Agents get them disabled.
  const apiKeyCodex = () =>
    harness.value === "codex" && (binding?.method ?? authMethod.value) === "api_key";
  function discoveryCredential() {
    if (catalogUnavailable || apiKeyCodex()) {
      return null;
    }
    if (mode.value === "dedicated" && pluginDiscoveryCredential === "none") {
      return {};
    }
    if (
      nativeProvider.value !== "openai" ||
      harness.value !== "codex" ||
      !["codex_pat", "credential_source"].includes(binding?.method ?? authMethod.value)
    ) {
      return null;
    }
    if (savedCredentialSource !== undefined) {
      return {
        credentialSource: {
          kind: "credential_source" as const,
          namespaceId,
          id: savedCredentialSource.id,
        },
      };
    }
    const source = boundSource ?? modelCredentialSource;
    return source?.kind === "credential_source" ? { credentialSource: source } : null;
  }
  let configurationSecretBindings = structuredClone(
    draft.configurationSecretBindings ??
      (rendered.configuration?.secretBindings as SecretBindings | undefined) ??
      {},
  );
  const stagedNativeSlackBindings = structuredClone(draft.stagedNativeSlackBindings ?? {});
  const hasConfigurationSource = (bindings = configurationSecretBindings) =>
    Object.values(bindings).some(({ source }) => source.kind === "credential_source");
  const configurationSourceDenial = (cause: unknown, bindings = configurationSecretBindings) =>
    hasConfigurationSource(bindings) ? namedDenial(cause) : undefined;
  const slackBotSource = () => {
    const source = configurationSecretBindings.SLACK_BOT_TOKEN?.source;
    return source?.kind === "credential_source" && source.namespaceId === namespaceId
      ? source
      : null;
  };
  const getSlackBotSourceId = () => slackBotSource()?.id ?? null;
  let directorySource: CredentialSourceReference | null = slackBotSource();
  let directoryUsesChannelSource = true;
  let directoryApproversAvailable = false;
  const getDirectorySourceId = () => directorySource?.id ?? null;
  const draftConnection: SlotConnection = {
    grantOnCreate: true,
    feedback: (slot) =>
      pluginConnectionNotice?.pluginId === slot.pluginId &&
      pluginConnectionNotice.slotId === slot.id
        ? pluginConnectionNotice
        : undefined,
    report(slot, message, retry) {
      pluginConnectionNotice = {
        pluginId: slot.pluginId,
        slotId: slot.id,
        message,
        ...(retry ? { retry } : {}),
      };
      pluginDiscovery.fields.refresh();
    },
    async refreshSlot(slot) {
      const page = await pluginDiscovery.refreshCatalog();
      return page?.credentialSlots?.find(
        (candidate) =>
          candidate.pluginId === slot.pluginId &&
          candidate.id === slot.id &&
          candidate.releaseSha256 === slot.releaseSha256,
      );
    },
    async attach(slot, sourceId, stage) {
      pluginConnectionNotice = {
        pluginId: slot.pluginId,
        slotId: slot.id,
        message: "Account connected. Creating the Agent grants it access to this account.",
      };
      if (!stage(sourceId)) {
        pluginConnectionNotice = undefined;
        return "The account was saved, but this plugin selection changed. Choose the account again.";
      }
      return pluginConnectionNotice.message;
    },
  };
  const pluginDiscovery = createPluginDiscovery({
    context,
    input: plugins,
    canDiscover: () => Boolean(discoveryCredential()),
    canPrefetch: () => pluginDiscoveryCredential !== null && Boolean(discoveryCredential()),
    isPending: () => pending,
    requestBody: (body) => ({
      ...discoveryCredential(),
      harnessId: harness.value,
      ...body,
    }),
    onCatalogRetired() {
      retirePluginConsent(draftConnection);
      pluginConnectionNotice = undefined;
    },
    deniedMessage: () =>
      "Plugins could not be refreshed. Your draft is unchanged. Check permission to create Agents in this Namespace" +
      (discoveryCredential()?.credentialSource
        ? " and to use the selected Credential Source."
        : "."),
    onCatalogPage(page) {
      pluginSlots = page.credentialSlots ?? [];
      const policies = installationCapabilities?.pluginCatalogs?.find(
        (candidate) => candidate.harnessId === harness.value,
      )?.pluginPolicies;
      pluginFields.setCapabilities(policies ? { ...policies, credentialSlots: pluginSlots } : null);
    },
    renderAccountConnection: (slot, stage) =>
      pluginConnectionControl(context, slot, draftConnection, stage),
    unavailableMessage: () => {
      if (catalogUnavailable) {
        return "This Installation has no plugin catalog for the selected Harness.";
      }
      return apiKeyCodex()
        ? "Codex plugins need a ChatGPT login. With an OpenAI API key, each selected plugin is disabled when the Agent deploys (PLUGIN_AUTH_REQUIRED). Choose Service Accounts or ChatGPT OAuth to browse and use plugins."
        : pluginDiscoveryCredential === "none"
          ? "Choose the Codex harness to browse this Installation's curated plugin catalog."
          : "For hosted plugin discovery, complete ChatGPT sign-in or choose Service Accounts and save the token as a Credential Source.";
    },
    availableMessage: () =>
      pluginDiscoveryCredential === "none"
        ? "Load the installation's curated plugin catalog. Access and tool availability are checked separately."
        : "Load plugins available to the selected credential. Your plugin selections stay unchanged.",
    createApproverField: (options) =>
      createSlackApproverField({
        context,
        getSourceId: getSlackBotSourceId,
        ...options,
      }),
  });
  const pluginFields = pluginDiscovery.fields;
  plugins.after(pluginsError.node);
  function applyPluginCapabilities() {
    const capabilities = installationCapabilities;
    const catalog = capabilities?.pluginCatalogs?.find(
      (candidate) => candidate.harnessId === harness.value,
    );
    const policies = catalog?.pluginPolicies;
    const discovery = catalog?.pluginDiscovery;
    catalogUnavailable = capabilities !== undefined && discovery === undefined;
    pluginDiscoveryCredential = discovery?.credential ?? (catalogUnavailable ? null : "required");
    pluginFields.setCapabilities(policies ? { ...policies, credentialSlots: pluginSlots } : null);
    defaultApprovers.hidden = policies?.approvers?.agent !== true;
    directoryApproversAvailable = !defaultApprovers.hidden;
    directorySourcePicker.setActive(directoryApproversAvailable && !directorySetup.hidden);
    if (!defaultApprovers.hidden) {
      defaultApprovers.refreshNames();
    } else if (capabilities && pluginApprovers !== undefined) {
      pluginApprovers = undefined;
      defaultApprovers.refreshValue();
    }
  }
  function resetPluginDiscovery() {
    if (pluginHarness !== harness.value) {
      pluginHarness = harness.value;
      plugins.value = "{}";
      pluginsError.clear();
      pluginSlots = [];
      applyPluginCapabilities();
    }
    pluginDiscovery.reset();
  }
  apiKey.addEventListener("input", updatePatEnrollment);
  name.addEventListener("input", updatePatEnrollment);
  for (const control of [nativeProvider, authMethod, harness]) {
    control.addEventListener("change", resetPluginDiscovery);
  }
  let pluginApprovers = structuredClone(
    Object.hasOwn(draft, "pluginApprovers") ? draft.pluginApprovers : presetPluginApprovers,
  );
  function createDirectorySourcePicker() {
    const currentId = slackBotSource()?.id;
    const picker = createCredentialSourcePicker(context, {
      ...staticCredentialSourceSelection,
      id: "approver-directory-source",
      label: "Slack bot Credential Source for people search",
      initial: directorySource,
      ...(currentId === undefined ? {} : { currentId }),
      onChange(source) {
        directorySource = source;
        directoryUsesChannelSource = source?.id === slackBotSource()?.id;
        defaultApprovers.refreshDirectory();
      },
    });
    picker.setRequired(false);
    return picker;
  }
  let directorySourcePicker = createDirectorySourcePicker();
  const directorySetup = element(
    "div",
    {},
    directorySourcePicker.field,
    element(
      "p",
      { className: "hint" },
      "Choose a saved Slack bot Credential Source to search by name. This choice is only for search and does not configure the Agent's Slack channel.",
    ),
  );
  const defaultApprovers = createSlackApproverField({
    context,
    label: "Default plugin approvers",
    getSourceId: getDirectorySourceId,
    getValue: () => pluginApprovers,
    onChange: (value) => {
      pluginApprovers = value;
      edited = true;
    },
    lazyNames: true,
    directorySetup,
    onDirectoryVisibilityChange: (visible) =>
      directorySourcePicker.setActive(directoryApproversAvailable && visible),
  });
  defaultApprovers.hidden = true;
  pluginFields.section.insertBefore(
    defaultApprovers,
    pluginFields.section.querySelector(".plugin-json"),
  );
  const workspaceInputs = Object.entries(WORKSPACE_DEFAULTS).map(([filename, content]) => {
    const input = element("textarea", {
      id: `workspace-${filename.replace(".", "-")}`,
      rows: "8",
      spellcheck: "false",
    });
    const initial = initialWorkspaceFiles[filename];
    input.value = typeof initial === "string" ? initial : content;
    return [filename, input] as const;
  });
  const workspaceSection = element(
    "section",
    {},
    element("h2", {}, "Workspace files"),
    element(
      "p",
      { className: "muted" },
      "Customize the OpenClaw defaults for this Agent. These files are applied before its first deployment runs. Clearing a field creates an empty file. After deployment, edit them in Workspace files on the Agent.",
    ),
    ...workspaceInputs.map(([filename, input]) => field(filename, input)),
  );
  let capabilityDiscoveryDone = false;
  let capabilityDiscoveryFailed = false;
  let capabilityDiscoveryDenied = false;
  // The Installation read is refused, but the Namespace's permission answer grants Agent create
  // (UX plan A2, finding 1901). The form then reads the Namespace's Agent capabilities (RFC-0026);
  // when that read succeeds, capabilityDiscoveryDone is set as for an administrator. Otherwise the
  // form refuses no option the API might accept: the preflight and Agent create still decide,
  // before and when anything is saved, and no hint claims an outcome.
  let capabilitiesUnreadable = false;
  const capabilitiesSettled = () => capabilityDiscoveryDone || capabilitiesUnreadable;
  // A refused create shows the API's 400 sentence. Its denial names nobody to ask once the
  // Installation read succeeded, which only an Installation administrator can do (finding 2113).
  const createRefusal = (cause: unknown, mutation: boolean) =>
    configurationSourceDenial(cause) ??
    (requestFailure(cause).status === 403 && capabilityDiscoveryDone && !capabilitiesUnreadable
      ? administratorMessage(cause)
      : rejectionMessage(cause, mutation));
  // The Namespace's permission answer this form decides with. A retry rereads it when the
  // console's read failed (finding 2110); the API still decides every write.
  let namespacePermissions = context.permissions;
  let permissionsUnknown = false;
  let permissionsReading = false;
  // Granting the saved Agent its credential access is Installation administration, which the API
  // refused this account: a retry cannot succeed, so the form offers none (finding 2109).
  let credentialGrantRefused = false;
  const provisionableExecutionModes = new Set();
  let nativeWorkersAvailable = false;
  // The OpenClaw execution modes the Installation admits, or undefined from a server that does
  // not report them; that keeps the earlier check, Dedicated from nativeWorkers only (#2670).
  let openclawExecutionModes: Set<string> | undefined;
  // The Installation's selected Sandbox Driver is unavailable right now, so it lists no OpenClaw
  // mode and refuses every Agent save (finding 1624).
  let sandboxDriverUnavailable = false;
  // Admission's refusal when the Sandbox Driver could provision Dedicated OpenClaw but its
  // settings refuse it; it names the setting to change (finding 2373).
  let dedicatedSettingRefusal: string | undefined;
  // Whether the form chose the execution mode, rather than the Preset, the draft or the user.
  let modeDefaulted =
    agent.executionMode === undefined && !Object.hasOwn(draft.inputs ?? {}, "mode");
  const openclawModeUsable = (value: string) =>
    openclawExecutionModes?.has(value) ?? (value === "embedded" || nativeWorkersAvailable);
  const defaultOpenClawMode = () =>
    capabilityDiscoveryDone && !openclawModeUsable("embedded") && openclawModeUsable("dedicated")
      ? "dedicated"
      : "embedded";
  // Anthropic and operator-managed Preset credentials fix OpenClaw to Embedded.
  const embeddedRequired = () =>
    nativeProvider.value === "anthropic" || binding?.method === "runtime";
  let provisioningRequestId = createClientRequestId();
  // The API admitted (or may have admitted) a job under provisioningRequestId. Create Agent
  // must then resend the same plan: the API answers an edited one with 409 "different plan".
  let requestAdmitted = false;
  let provisioningAttempt: ProvisioningAttempt | null = null;
  // A job that succeeded while its deployment read was refused completes on the form: the
  // completed line offers Open Agent, and the form stays terminal so a resubmit cannot replay
  // the finished request under the same ID.
  let completedOnForm = false;
  // Create can resend an admitted plan after the retry endpoint refuses a finished job.
  let admittedAttempt: ProvisioningAttempt | undefined;
  const capabilityStatus = element(
    "p",
    { id: "create-agent-capability-status", className: "hint", role: "status" },
    "Checking installation capabilities…",
  );
  // Above the form, not mid-form: why a member's form offers what it does (UX plan A2).
  // Granting an Agent access to its Secrets is Installation administration, so the member learns
  // before Create that an administrator finishes that step.
  const namespaceName = context.namespace?.name ?? "this Namespace";
  const memberAccess = `${
    typeof presetOptions.presetName === "string"
      ? `You can create Agents in ${namespaceName}. Installation-wide capabilities are not readable with your access, so the options below come from this Namespace's Presets.`
      : `You can create Agents in ${namespaceName}. Installation-wide capabilities are not readable with your access, so Create Agent checks the Configuration with the server before saving it.`
  } ${MEMBER_CREDENTIAL_ACCESS}`;
  // A refused Installation read with no known Agent create grant is a refusal, not a hint: it
  // takes the same slot, with the permission retry as its action (finding 2092).
  const retryPermissionCheck = button("Retry permission check", () => void rereadPermissions(), {
    tone: "secondary",
  });
  const accessBody = element("p", { className: "status-body" }, memberAccess);
  const accessActions = element(
    "div",
    { className: "status-actions", hidden: true },
    retryPermissionCheck,
  );
  const accessStatus = statusBlock("info", "Your access", [accessBody, accessActions], [], {
    id: "create-agent-access",
    hidden: true,
  });
  function showAccess(tone: "info" | "warning" | "danger", body: string) {
    setStatusTone(accessStatus, tone);
    setText(accessBody, body);
    accessActions.hidden = !permissionsUnknown;
    accessStatus.hidden = false;
  }
  // The Preset this form started from (flows.md C8).
  const presetBadge =
    typeof presetOptions.presetName === "string"
      ? element(
          "p",
          { id: "create-agent-origin", className: "create-agent-origin" },
          element("span", { className: "badge" }, `From Preset · ${presetOptions.presetName}`),
        )
      : null;
  let pending = false;
  let channelEnrollmentPending = false;
  let createPending = false;
  let outcomeUnknown = false;
  let rejectedAgentAttempt:
    | { kind: "ordinary" }
    | { kind: "repository-scoped"; repositoryPolicy: "current" | "reloading" | "reload-required" }
    | undefined;
  let savedSecret = draft.savedSecret;
  let savedConfiguration = draft.savedConfiguration;
  let savedAgent: SavedAgent | undefined;
  const feedback = element("p", { className: "error", role: "alert" });
  const savedStatus = element("p", { className: "hint", role: "status" });
  // The live status line for a provisioning request in flight. It reads only the polled job's
  // own status and phase; the lines below keep their sentences (findings 1424, 2423).
  const provisioningMeter = createProvisioningProgress();
  // Create's refusals show in the danger status block (UX plan C1). The line above keeps its
  // markup so open changes to the lines around it still merge.
  setStatusTone(feedback, "danger");
  const submit = element(
    "button",
    { type: "submit", form: formId, className: "button button--primary" },
    "Create Agent",
  );
  const startOver = button("Start over", () => {
    if (!discardsWork() || window.confirm("Discard this draft and start again?")) {
      context.drafts.forget("channels");
      renderCreateAgent(context);
      focusAfterReplacement(context);
    }
  });
  // A refusal of a Configuration setting the Preset's variables filled names those variables, and
  // this action reopens the Preset with its variables kept and those fields marked (finding 3122).
  // It shows while Start over is enabled: nothing this form saved would be left behind.
  let refusedVariables: Pick<PresetReturn, "variables" | "refusal"> | undefined;
  const changePresetVariables = button(
    "Change Preset variables",
    () => {
      const presetDraft = presetOptions.presetDraft;
      if (!refusedVariables || !presetDraft || startOver.disabled) {
        return;
      }
      if (
        !(changedHere || edited) ||
        window.confirm("Discard the changes on this form and go back to the Preset?")
      ) {
        context.drafts.forget("channels");
        renderCreateAgent(context, undefined, { draft: presetDraft, ...refusedVariables });
      }
    },
    { tone: "secondary" },
  );
  function offerPresetVariableChange(serverMessage: string | undefined) {
    // The Configuration JSON as Create sent it, against the values the Preset rendered.
    const variables = refusedPresetVariables(serverMessage, presetOptions.settingVariables, {
      submitted: parseObject(configuration),
      rendered: rendered.configuration?.values,
    });
    refusedVariables =
      serverMessage && variables.length ? { variables, refusal: serverMessage } : undefined;
    if (!refusedVariables) {
      return;
    }
    const labels = presetVariableLabels(variables);
    setText(changePresetVariables, `Change ${labels}`);
    // The variable follows the refusal, before its request ID.
    const text = feedback.textContent ?? "";
    const requestId = text.lastIndexOf(" Request ID: ");
    const at = requestId === -1 ? text.length : requestId;
    feedback.textContent = `${text.slice(0, at)} The Preset ${variables.length > 1 ? "variables" : "variable"} ${labels} filled this setting.${text.slice(at)}`;
    if (presetOptions.presetDraft) {
      feedback.append(" ", changePresetVariables);
    }
  }
  const retryProvisioning = button("Retry provisioning request", () => {
    if (!provisioningAttempt || pending) {
      return;
    }
    // A retried request is in flight like the first one: mark it busy so Retry hides for its
    // run too, not only for the initial submission. submitProvisioningAttempt's finally
    // clears it through endCreate.
    createPending = true;
    void submitProvisioningAttempt(provisioningAttempt, provisioningAttempt.statusUrl);
  });
  // A refused Installation read stays refused: its access block offers a permission reread instead.
  const retryCapabilityDiscovery = button("Retry capability check", () => {
    void loadInstallationCapabilities();
  });
  const recoveryMessage = element("p", { className: "muted" });
  const requireRepositoryReload = () => {
    rejectedAgentAttempt = { kind: "repository-scoped", repositoryPolicy: "reload-required" };
  };
  const repositoryRetryLocked = () =>
    rejectedAgentAttempt?.kind === "repository-scoped" &&
    rejectedAgentAttempt.repositoryPolicy !== "current";
  const requiresRepositories = () => rejectedAgentAttempt?.kind === "repository-scoped";
  const reloadRepositories = button("Reload repository choices", async () => {
    if (rejectedAgentAttempt?.kind !== "repository-scoped" || !savedConfiguration) {
      return;
    }
    pending = true;
    rejectedAgentAttempt = { kind: "repository-scoped", repositoryPolicy: "reloading" };
    updateControls();
    feedback.textContent = "";
    try {
      const outcome = await repositories.reload();
      switch (outcome.kind) {
        case "obsolete":
        case "expired":
          return;
        case "success":
          rejectedAgentAttempt = { kind: "repository-scoped", repositoryPolicy: "current" };
          recovery.hidden = false;
          recoveryMessage.textContent = repositories.scoped()
            ? "Review the retained GitHub selections against the current limits before retrying."
            : "Select at least one current repository and an authorization level to retry this Agent. To continue without repository access, start a new draft; the saved Configuration will remain available.";
          savedStatus.textContent = `Repository choices reloaded. Configuration ${savedConfiguration.id} remains saved and will be reused if you retry Agent creation.`;
          return;
        case "denied":
          requireRepositoryReload();
          recovery.hidden = false;
          feedback.textContent = `Repository choices could not be reloaded because Agent creation is denied. Configuration ${savedConfiguration.id} remains saved. Retry the reload or start a new draft.`;
          return;
        case "conflict":
          requireRepositoryReload();
          recovery.hidden = false;
          feedback.textContent = `Repository choices could not be reloaded because this Namespace no longer accepts new Agents. Configuration ${savedConfiguration.id} remains saved. Start a new draft only after the Namespace can accept Agents again.`;
          return;
        case "unavailable":
          requireRepositoryReload();
          recovery.hidden = false;
          feedback.textContent = `Repository choices could not be reloaded. Configuration ${savedConfiguration.id} remains saved. Retry the reload or start a new draft.`;
          return;
      }
    } finally {
      if (context.isCurrent()) {
        pending = false;
        updateControls();
      }
    }
  });
  const startNewDraft = button("Start a new draft", () => {
    if (
      savedConfiguration &&
      window.confirm(
        `Configuration ${savedConfiguration.id} will remain saved. Start a new Agent draft?`,
      )
    ) {
      context.drafts.forget("channels");
      renderCreateAgent(context);
    }
  });
  const recovery = element(
    "section",
    { className: "agent-card", hidden: true, "aria-labelledby": "create-recovery-title" },
    element("h2", { id: "create-recovery-title" }, "Recover from a rejected Agent save"),
    recoveryMessage,
    element("div", { className: "form-actions" }, reloadRepositories, startNewDraft),
  );
  const repositoryDeploymentWarning = element(
    "p",
    { id: "create-agent-repository-warning", className: "hint", hidden: true },
    `Create Agent requests deployment. ${FIRST_REPOSITORY_DEPLOYMENT_WARNING} Select a repository to save a draft.`,
  );
  // Repository choices that keep Create waiting say why, and offer their retry, on the
  // Repositories tab. The action row names them as the cause and opens that tab from any tab.
  const repositoryBlock = element(
    "p",
    { id: "create-agent-repository-block", className: "hint", hidden: true },
    "Repository choices prevent Create Agent. ",
    button("Open Repositories", () => {
      revealField(repositories.section);
      repositories.section.focus();
    }),
  );
  const actions = element(
    "div",
    { className: "form-actions" },
    repositoryBlock,
    repositoryDeploymentWarning,
    // The status line shares the sticky action bar (finding 2098 keeps Create Agent in view
    // there), so the reader who just selected it sees provisioning without scrolling: it pins
    // above the buttons while the request runs and leaves the bar when it ends or is refused.
    provisioningMeter.section,
    // Cancel is the explicit discard; other exits keep the draft (finding 1902).
    button("Cancel", () => {
      const configurationToKeep = savedAgent ? undefined : savedConfiguration;
      const confirmation = configurationToKeep
        ? `Discard this draft? Configuration ${configurationToKeep.id} will remain saved. A new draft can save another Configuration.`
        : "Discard this draft?";
      if ((!configurationToKeep && !discardsWork()) || window.confirm(confirmation)) {
        context.setDiscardOnExit(true);
        context.navigate("agents");
      }
    }),
    startOver,
    retryProvisioning,
    submit,
  );
  const nativeAdmin = element("input", {
    type: "checkbox",
    id: "native-admin",
    "aria-describedby": "native-admin-help",
  });
  nativeAdmin.checked = draft.nativeAdmin ?? false;
  let nativeAdminAvailable = false;
  const nativeAdminHelp = element("p", { id: "native-admin-help", className: "hint" });
  const nativeAdminField = element(
    "div",
    { className: "field" },
    element("label", {}, nativeAdmin, " Enable browser chat"),
    nativeAdminHelp,
  );
  const channelEditor = element("div", { className: "create-channels" });
  let credentialBindingFields: { key: string; field: HTMLElement } | undefined;
  let credentialBindingFieldsGeneration = 0;
  const networkProxyFields = createNetworkProxyFields({
    context,
    id: "create-network-proxy",
    ...(draft.networkProxy === undefined ? {} : { initial: draft.networkProxy }),
    onChange() {
      edited = true;
      updateControls();
    },
  });
  proxyFieldsForControls = networkProxyFields;
  const networkProxySection = element(
    "section",
    { className: "card" },
    element("h2", {}, "Gateway channel proxy"),
    networkProxyFields.node,
  );
  // The intro names repository access only where the Installation offers it (finding 2423).
  const introText = (repositoryAccess: boolean) =>
    `Choose a model${repositoryAccess ? " and repository access" : ""}. Add Slack when you want this Agent to work with your team.`;
  const intro = element("p", { className: "muted" }, introText(true));
  // The collapsed Runtime details still name the selected execution mode.
  const runtimeModeSummary = element("span", { className: "muted" });
  // Basics starts with the Preset this form was filled from. Another Preset, or No Preset, fills
  // the form again as Start over does, so it asks first when the form has changes (finding 1902).
  const replaceForm = (
    settings: PresetLaunchSettings,
    options: PresetOptions,
    replacement: Partial<CreateAgentDraft>,
  ) => {
    const hasChanges = isTouched();
    if (
      startOver.disabled ||
      (hasChanges && !window.confirm("Discard this draft and fill the form again?"))
    ) {
      return false;
    }
    // The Preset can arrive between keystrokes. A confirmed discard still starts at the heading.
    const focused = hasChanges ? null : document.activeElement;
    const selection =
      focused === configuration
        ? {
            text: configuration.value,
            start: configuration.selectionStart,
            end: configuration.selectionEnd,
            direction: configuration.selectionDirection,
            top: configuration.scrollTop,
            left: configuration.scrollLeft,
          }
        : null;
    context.drafts.forget("channels");
    const next = renderAgentForm(context, settings, options, replacement, operateAnswer);
    focusAfterReplacement(context, () => {
      if (focused === name) {
        next.name.focus();
      } else if (focused === configuration || focused?.parentElement === tabs) {
        const editor = next.configuration;
        let target: HTMLElement | null;
        if (selection) {
          revealField(editor);
          // Keep the section open, but require a deliberate Tab before editing different text.
          target =
            selection.text === editor.value
              ? editor
              : next.tabs.querySelector('[aria-selected="true"]');
        } else {
          target = next.tabs.querySelector(`#${focused.id}`);
          target?.click();
        }
        if (!target) {
          return;
        }
        if (next.presetBadge) {
          setDescription(target, next.presetBadge.id, true);
        }
        if (selection && target === editor) {
          editor.setSelectionRange(selection.start, selection.end, selection.direction);
          editor.focus();
          editor.scrollTo(selection.left, selection.top);
        } else {
          target.focus();
        }
      }
    });
    return true;
  };
  const presets = createPresetFields(secretContext, replaceForm, returning, {
    applied: presetOptions.presetDraft,
    appliedName: presetOptions.presetName,
    pending: draft.presetChoice,
    clear: () => replaceForm({}, {}, {}),
  });
  const presetSection = presets.section;
  const presetNonDirectSources = nonDirectCredentialSourceBindings(presetCredentialSources);
  const directCredentialSources = createDirectCredentialSourcesEditor(context, {
    initial:
      draft.directCredentialSources ?? directCredentialSourceBindings(presetCredentialSources),
    reservedSourceIds: () => {
      const ids = new Set(presetNonDirectSources.map((entry) => entry.sourceId));
      if (savedCredentialSource?.id) {
        ids.add(savedCredentialSource.id);
      }
      if (modelCredentialSource?.kind === "credential_source") {
        ids.add(modelCredentialSource.id);
      }
      if (binding?.method === "credential_source") {
        ids.add(binding.sourceId);
      }
      return ids;
    },
    cardClass: "direct-credentials-section",
    onChange() {
      edited = true;
      feedback.textContent = "";
      updateControls();
    },
  });
  let repositories: Repositories;
  const basicsPanel = element(
    "div",
    {},
    presetSection,
    field("Agent name", name, "Unique within this Namespace."),
    authSection,
    nativeAdminField,
    element(
      "details",
      { className: "launch-runtime" },
      element("summary", {}, "Runtime details", runtimeModeSummary),
      field(
        "Execution mode",
        mode,
        "Codex uses Dedicated execution. OpenClaw uses Dedicated execution with a Sandbox Driver that provisions it, and Embedded execution without a Sandbox Driver. Slack requires Dedicated execution.",
      ),
    ),
    directCredentialSources.section,
  );
  const repositoriesPanel = element(
    "div",
    {},
    (repositories = createRepositoryFields(
      context,
      (changed) => {
        if (changed) {
          edited = true;
        }
        feedback.textContent = "";
        updateControls();
      },
      {
        ...agent,
        scopedGrants: draft.scopedGrants,
        ...(draft.repositoryAccess ? { repositoryAccess: draft.repositoryAccess } : {}),
      },
      // New-Agent repository choices authorize Agent create: read them once an answer allows it,
      // never to learn the answer (finding 2909).
      { held: namespacePermissions?.agents?.create !== true },
    )).section,
  );
  const pluginsPanel = element("div", {}, pluginFields.section);
  const gatewayCredentialBindings = createConfigurationCredentialBindings(context, {
    bindings: () => configurationSecretBindings,
    excludedKeys: () => slackCredentialBindingKeys(parseObject(configuration)),
    disabled: () => pending || outcomeUnknown || Boolean(savedConfiguration),
    onChange(key, binding) {
      configurationSecretBindings = changeConfigurationBinding(
        configurationSecretBindings,
        key,
        binding,
      );
      edited = true;
      configurationError.clear();
    },
    onStateChange: () => updateControls(),
  });
  context.holdWhileWriting({
    writing: () => channelEnrollmentPending || gatewayCredentialBindings.pending(),
    // The open credential editor already reports that creation is in progress.
    held: () => undefined,
  });
  const configurationPanel = element(
    "div",
    {},
    field(
      "Configuration JSON",
      configuration,
      "Provider and model selections update this JSON. Supported Dedicated runtimes provision and deploy from this form unless you set GitHub access per repository. Embedded and unsupported runtimes save a draft for later deployment. Slack token Credential Sources can be selected in the channel editor.",
      configurationError.node,
    ),
    gatewayCredentialBindings.section,
    reset,
  );
  const workspacePanel = element("div", {}, workspaceSection);
  // Channels save through their own editor, outside the form, so its controls never submit it.
  // The Gateway channel proxy is with them, outside the form, as on the long form.
  const channelsPanel = element("div", {}, channelEditor, networkProxySection);
  const form = element(
    "form",
    { id: formId, className: "agent-form agent-card", novalidate: "" },
    basicsPanel,
    configurationPanel,
    pluginsPanel,
    repositoriesPanel,
    workspacePanel,
  );
  const tabs = createAgentTabs(
    [
      ["basics", "Basics", basicsPanel],
      ["configuration", "Configuration", configurationPanel],
      ["plugins", "Plugins", pluginsPanel],
      ["channels", "Channels", channelsPanel],
      ["repositories", "Repositories", repositoriesPanel],
      ["workspace", "Workspace files", workspacePanel],
    ],
    (panel) => {
      if (!presetBadge || presetBadge.parentElement === panel) {
        return;
      }
      // On Basics the chooser can show a different, unapplied Preset. Keep the origin
      // beside the fields it filled. Channels lives outside the form.
      if (panel === basicsPanel) {
        presetSection.after(presetBadge);
      } else {
        panel.prepend(presetBadge);
      }
    },
  );
  form.addEventListener("beforeinput", (event) => {
    // Model ID and JSON can undo each other's edits. Dropping a stale edit must
    // not silently redirect the same action to an unrelated field such as Name.
    if (
      modelHistory === "discarded" &&
      isModelField(document.activeElement) &&
      !isModelField(event.target) &&
      event instanceof InputEvent &&
      (event.inputType === "historyUndo" || event.inputType === "historyRedo")
    ) {
      event.preventDefault();
    }
  });
  // Record the edit before the Configuration JSON input handler can replace its own text.
  form.addEventListener(
    "input",
    (event) => {
      if (event.isTrusted && event instanceof InputEvent) {
        if (isModelField(event.target)) {
          controlsWithEdits.add(event.target);
          modelHistory ??= "edited";
        } else {
          modelHistory = undefined;
        }
      }
    },
    { capture: true },
  );
  // The Preset chooser keeps its own variables, draft and checks: the form's do not include it.
  const inPresetChooser = (target: EventTarget | null) =>
    target instanceof Node && presetSection.contains(target);
  form.addEventListener("input", (event) => {
    if (inPresetChooser(event.target)) {
      return;
    }
    edited = true;
    const control = event.target;
    edited = true;
    if (
      control instanceof HTMLInputElement ||
      control instanceof HTMLSelectElement ||
      control instanceof HTMLTextAreaElement
    ) {
      control.setCustomValidity("");
    }
    if (event.target === name || event.target === alternateSecretName) {
      clearSupersededSecretConflict();
    }
    if (event.target === name) {
      checkName();
      if (nameTakenMarked) {
        nameTakenMarked = false;
        setFieldError(name, "");
      }
    }
  });
  form.addEventListener("change", (event) => {
    if (!inPresetChooser(event.target)) {
      edited = true;
    }
  });
  const draftInputs = {
    name,
    mode,
    harness,
    nativeProvider,
    authMethod,
    modelCredentialChoice: modelSourcePicker.control,
    model,
    modelChoice,
    configuration,
    plugins,
    ...Object.fromEntries(workspaceInputs),
  };
  if (draft.inputs && useModelChoices) {
    modelChoice.replaceChildren(
      element("option", { value: "" }, "Choose a model"),
      ...modelChoices(draft.inputs.nativeProvider).map((id) =>
        element("option", { value: id }, id),
      ),
    );
  }
  for (const [key, input] of Object.entries(draftInputs)) {
    const value = draft.inputs?.[key];
    if (value !== undefined) {
      input.value = value;
    }
  }
  let appliedProvider = nativeProvider.value;
  manualModel = draft.manualModel ?? manualModel;
  // Whether the reader changed the form or its Preset variables: Cancel then asks first, and a
  // reload or tab close warns. Restoring a draft and the form's own updates fire no trusted event.
  let touched = Boolean(draft.touched);
  // Whether the reader changed this form itself, not only the Preset variables before it.
  let changedHere = false;
  const markTouched = (event: Event) => {
    if (inPresetChooser(event.target)) {
      return;
    }
    touched ||= event.isTrusted;
    changedHere ||= event.isTrusted;
  };
  for (const node of [form, channelEditor]) {
    node.addEventListener("input", markTouched);
    node.addEventListener("change", markTouched);
  }
  toggleModel.addEventListener("click", markTouched);
  // Repository edits and other button-only changes set `edited`.
  const isTouched = () => touched || edited;
  // Cancel and Start over also discard Preset variables the reader changed and has not used yet,
  // so they ask first for those too (finding 1902).
  const discardsWork = () => isTouched() || presets.capture()?.touched === true;
  const captureDraft = (): CreateAgentDraft => ({
    touched: isTouched(),
    presetChoice: presets.capture(),
    nativeAdmin: nativeAdmin.checked,
    rendered,
    presetOptions,
    // Keep raw editor text, including invalid JSON. Password controls are deliberately excluded.
    inputs: Object.fromEntries(
      Object.entries(draftInputs).map(([key, input]) => [key, input.value]),
    ),
    manualModel,
    networkProxy: networkProxyFields.draft(),
    pluginApprovers,
    edited,
    nativeCodexEntry,
    pendingModelSettings,
    pendingPrimaryModel,
    pendingModelSelections,
    configurationSecretBindings,
    stagedNativeSlackBindings,
    modelCredentialSource,
    modelCredentialSecret,
    oauthLogin: oauthLogin.capture(),
    repositoryAccess: repositories.access(),
    scopedGrants: repositories.scopedGrants(),
    directCredentialSources: directCredentialSources.capture(),
    savedSecret,
    savedCredentialSource,
    savedConfiguration,
    // A restored form has no password field (it is never kept), so the Secret this form saved
    // from it becomes the chosen model credential (finding 1934).
    ...(passwordAuth && savedSecret
      ? { modelCredentialSource: savedSecret.ref, modelCredentialSecret: savedSecret }
      : {}),
  });
  // A changed form, Preset variables changed and not used yet, or resources a refused Create
  // saved would lose work on reload.
  const unsavedDraft = (captured?: CreateAgentDraft) =>
    Boolean(
      captured?.touched ||
      captured?.presetChoice?.touched ||
      captured?.savedSecret ||
      captured?.savedCredentialSource ||
      captured?.savedConfiguration,
    );
  // A refused Create leaves the form to fix and retry, so it is a draft again: the reload warning
  // and the kept form survive it (finding 1934). A draft restores only the saved resources, so an
  // uncertain outcome, an admitted provisioning job or a repository
  // policy refusal (which locks the retry until a reload) keeps the form uncaptured, as an Agent
  // that may exist does.
  function keepDraftAfterRefusal() {
    if (
      !savedAgent &&
      !outcomeUnknown &&
      !requestAdmitted &&
      !provisioningAttempt &&
      rejectedAgentAttempt?.kind !== "repository-scoped"
    ) {
      context.setDraftCapture(captureDraft, unsavedDraft);
    }
  }
  function parseObject(
    input: HTMLTextAreaElement,
    error?: ReturnType<typeof fieldError>,
    diagnostic = jsonObjectDiagnostic(input.value),
  ): Record<string, unknown> | undefined {
    if (diagnostic.kind === "valid") {
      return diagnostic.value;
    }
    if (error) {
      error.show(diagnostic.message);
      focusJsonEditor(
        input,
        error.node,
        diagnostic.kind === "invalid-json" ? diagnostic.offset : undefined,
      );
      followEditorError(input, {
        actions,
        beforeResize: () => {
          if (input === configuration) {
            sizeConfigurationEditor();
          }
        },
        isCurrent: () => context.isCurrent(),
      });
    }
    return undefined;
  }
  // Size the editor before the user selects text. Shrinking it when the error appears
  // can hide the selection at the bottom of a long draft.
  function sizeConfigurationEditor() {
    configuration.style.setProperty(
      "--create-editor-actions-height",
      `${Math.ceil(actions.getBoundingClientRect().height)}px`,
    );
  }
  configuration.addEventListener("focus", sizeConfigurationEditor);
  function focusConfiguration() {
    focusJsonEditor(configuration, configurationError.node);
  }
  // The JSON is the thing to fix: open its tab and section and put the caret there (finding 1903).
  function focusJsonEditor(input: HTMLTextAreaElement, error: HTMLElement, offset?: number) {
    revealField(input);
    const details = input.closest("details");
    if (details) {
      details.open = true;
    }
    if (offset !== undefined) {
      input.setSelectionRange(offset, offset);
    }
    input.focus();
    if (error.hidden) {
      return;
    }
    // Reveal the message above the sticky actions if the editor can stay in view.
    const limit = Math.min(
      document.documentElement.clientHeight,
      actions.getBoundingClientRect().top,
    );
    const shift = Math.ceil(error.getBoundingClientRect().bottom - limit);
    if (shift > 0 && shift <= input.getBoundingClientRect().top) {
      window.scrollBy(0, shift);
    }
  }
  function hasEnabledChannel(values: Record<string, unknown>) {
    const channels = values.channels;
    if (channels === null || typeof channels !== "object" || Array.isArray(channels)) {
      return false;
    }
    return ["slack", "msteams"].some((id) => {
      const config = responseFields(channels)[id];
      return (
        config !== null &&
        typeof config === "object" &&
        !Array.isArray(config) &&
        responseFields(config).enabled !== false
      );
    });
  }
  function renderChannelEditor() {
    const values = parseObject(configuration);
    if (values === undefined) {
      credentialBindingFields = undefined;
      ++credentialBindingFieldsGeneration;
      updateControls();
      channelEditor.replaceChildren(
        element(
          "section",
          { className: "channels-section" },
          element("div", { className: "channel-heading" }, element("h2", {}, "Channels")),
          statusBlock(
            "danger",
            null,
            "Enter a valid Configuration JSON object before configuring channels.",
            [],
            { role: null },
          ),
        ),
      );
      return;
    }
    function updateConfigurationBindings(next: SecretBindings) {
      const previousBot = slackBotSource()?.id;
      configurationSecretBindings = structuredClone(next);
      if (previousBot === slackBotSource()?.id) {
        return;
      }
      if (directoryUsesChannelSource) {
        directorySource = slackBotSource();
        const previous = directorySourcePicker;
        previous.setActive(false);
        directorySourcePicker = createDirectorySourcePicker();
        previous.field.replaceWith(directorySourcePicker.field);
        directorySourcePicker.setActive(directoryApproversAvailable && !directorySetup.hidden);
      }
      defaultApprovers.refreshDirectory();
      pluginDiscovery.update();
    }
    const referenced = new Set(slackCredentialBindingKeys(values));
    const removed = Object.keys(stagedNativeSlackBindings).filter((key) => !referenced.has(key));
    if (removed.length && !savedConfiguration) {
      const next = { ...configurationSecretBindings };
      for (const key of removed) {
        const original = stagedNativeSlackBindings[key];
        if (original) {
          next[key] = original;
        } else {
          delete next[key];
        }
        delete stagedNativeSlackBindings[key];
      }
      updateConfigurationBindings(next);
    }
    const channels = renderChannels({
      values,
      executionMode: mode.value,
      readOnly: Boolean(savedConfiguration),
      drawerContext: {
        drafts: context.drafts,
        // The Configuration picker can replace the bindings after this tab renders.
        // Snapshot the current draft when the drawer opens.
        get baseline() {
          return JSON.stringify([values, configurationSecretBindings]);
        },
        get secretBindings() {
          return configurationSecretBindings;
        },
        operatorId: context.operatorId,
        ...(context.installationAdmin == null
          ? {}
          : { installationAdmin: context.installationAdmin }),
        namespaceId,
        request,
        agentName: () => name.value,
        creating: true,
        isCurrent: context.isCurrent,
        onExpired: context.onExpired,
      },
      copy: {
        editableDescription:
          "Stage Slack settings into this Configuration JSON. They are saved when you create the Agent.",
        drawerNotice:
          "Channel and credential binding settings apply to this form’s Configuration JSON.",
        drawerFootnote:
          "Channel settings and selected Credential Source bindings are not persisted until you create the Agent.",
        saveLabel: "Apply channel settings",
        readOnlyDescription:
          "This saved initial Configuration is fixed for this create form." +
          (credentialGrantRefused
            ? ""
            : " Retrying Agent creation will reuse these channel settings."),
        readOnlyCardMessage: "This saved initial Configuration cannot be edited from this form.",
      },
      onStateChange: ({ pending }) => {
        channelEnrollmentPending = pending;
      },
      onSave: async (updatedValues, options = {}) => {
        if (!context.isCurrent() || pending || outcomeUnknown || savedConfiguration) {
          throw new Error("This view has changed. Reopen Agent creation before applying channels.");
        }
        context.drafts.forget("channels");
        edited = true;
        setModelFieldValue(configuration, JSON.stringify(updatedValues, null, 2));
        if (options.secretBindings !== undefined) {
          updateConfigurationBindings(options.secretBindings);
        }
        configurationError.clear();
      },
      onSaved: (focus) => {
        if (
          !context.isCurrent() ||
          !channels.isConnected ||
          channels.parentElement !== channelEditor
        ) {
          return;
        }
        // Closing the drawer may have returned focus to the opener we are about to replace.
        const restoreFocus = mayReturnFocus(channels);
        renderChannelEditor();
        if (restoreFocus && focus) {
          const action = [
            ...channelEditor.querySelectorAll<HTMLButtonElement>(".channel-actions button"),
          ].find((node) => node.textContent === focus && !node.closest("[hidden], [inert]"));
          const heading = action?.closest(".channel-card")?.querySelector("h2");
          focusSaveOutcome(channelEditor, [action], heading);
        }
      },
    });
    const excludeKeys = slack.support(values).supported
      ? SLACK_SECRET_BINDINGS.map(({ key }) => key)
      : [];
    const bindingKeys = slackCredentialBindingKeys(values).filter(
      (key) => !excludeKeys.includes(key),
    );
    const bindingFieldsKey = JSON.stringify([bindingKeys, Boolean(savedConfiguration)]);
    if (credentialBindingFields?.key !== bindingFieldsKey) {
      const generation = ++credentialBindingFieldsGeneration;
      const currentBindings =
        savedConfiguration?.secretBindings ??
        (rendered.configuration?.secretBindings as SecretBindings | undefined);
      credentialBindingFields = {
        key: bindingFieldsKey,
        field: createSlackCredentialBindingFields(context, {
          values,
          bindings: configurationSecretBindings,
          ...(currentBindings ? { currentBindings } : {}),
          excludeKeys,
          disabled: Boolean(savedConfiguration),
          onChange(key, binding) {
            if (generation !== credentialBindingFieldsGeneration) {
              return;
            }
            edited = true;
            if (!Object.hasOwn(stagedNativeSlackBindings, key)) {
              stagedNativeSlackBindings[key] = structuredClone(
                configurationSecretBindings[key] ?? null,
              );
            }
            updateConfigurationBindings(
              changeConfigurationBinding(configurationSecretBindings, key, binding),
            );
            configurationError.clear();
            updateControls();
          },
        }),
      };
    }
    const modeWarning =
      mode.value === "embedded" && hasEnabledChannel(values)
        ? statusBlock(
            "danger",
            null,
            "Channels require Dedicated execution. Select Dedicated under Runtime details or disable configured channels before creating the Agent.",
            [],
            { role: null },
          )
        : null;
    channelEditor.replaceChildren(
      channels,
      credentialBindingFields.field,
      ...(modeWarning ? [modeWarning] : []),
    );
    updateControls();
  }
  const canUseEmbeddedStatic = () =>
    harness.value === "openclaw" &&
    mode.value === "embedded" &&
    authMethod.value === "api_key" &&
    installationCapabilities?.openclaw?.embeddedModelSources === true;
  const usesDedicatedStaticMethod = () =>
    nativeProvider.value === "openai" &&
    mode.value === "dedicated" &&
    (authMethod.value === "api_key" ||
      (harness.value === "codex" && authMethod.value === "codex_pat"));
  const staticSourceRequired = () =>
    canUseEmbeddedStatic() ||
    (usesDedicatedStaticMethod() &&
      installationCapabilities?.modelCredentialSourcePresets?.includes(
        authMethod.value === "codex_pat" ? "codex-pat" : "openai",
      ) === true);
  const canUseManagedStatic = () =>
    staticSourceRequired() || (usesDedicatedStaticMethod() && !capabilityDiscoveryDone);
  const usesModelSourcePicker = () =>
    !binding &&
    !passwordAuth &&
    (canUseManagedStatic() ||
      (nativeProvider.value === "openai" &&
        mode.value === "dedicated" &&
        harness.value === "codex" &&
        authMethod.value === "credential_source"));
  const usesManagedStatic = () =>
    savedCredentialSource !== undefined ||
    (!binding &&
      !savedCredentialSource &&
      ((passwordAuth && staticSourceRequired()) ||
        (!passwordAuth && canUseManagedStatic() && modelSourcePicker.creating)));
  const usesExistingModelSource = () => usesModelSourcePicker() && !modelSourcePicker.creating;
  const hasCredentialSources = () =>
    presetNonDirectSources.length > 0 || directCredentialSources.hasRows();
  // A fixed Preset model Source is ready to submit. Interactive enrollment, direct
  // Credential Sources, and per-repository GitHub access still use the draft path.
  const shouldProvision = () =>
    !repositories.scoped() &&
    !usesManagedStatic() &&
    !usesExistingModelSource() &&
    !hasCredentialSources() &&
    (binding !== undefined || authMethod.value !== "credential_source") &&
    mode.value === "dedicated" &&
    provisionableExecutionModes.has(mode.value);
  // Every step of a provisioning plan needs a ready Namespace, so the API would refuse it; a
  // draft plan still saves (finding 2007, #2867).
  const provisioningWaitsForNamespace = () =>
    Boolean(notReady) && (shouldProvision() || (!savedCredentialSource && usesManagedStatic()));
  // A Namespace that takes no new Agent, draft or not: an adopted one still provisioning, which
  // becomes ready by waiting, or one that turned failed or deleting, or went missing, while the
  // form was open, which never does (finding 2022). A refocus still rechecks it.
  const namespaceRefusesAgents = () => Boolean(notReady?.blocked);
  const namespaceEnded = () =>
    Boolean(notReady?.missing) ||
    (namespaceRefusesAgents() && ["failed", "deleting"].includes(context.namespace?.status ?? ""));
  // The Namespace can become ready while the form is open. Reread only its status, on refocus
  // and while Create Agent waits for it, and update just the note and the gate: the draft,
  // focus and field values stay (finding 2012). A failed read keeps the 10 s wait going
  // (finding 2021); a form that Start over replaced stops for good.
  let namespaceTimer: number | undefined;
  let namespaceReading = false;
  const namespaceGateShown = () =>
    !savedAgent &&
    !provisioningAttempt &&
    !namespaceEnded() &&
    (provisioningWaitsForNamespace() || namespaceRefusesAgents());
  const recheckNamespace = async () => {
    clearTimeout(namespaceTimer);
    namespaceTimer = undefined;
    if (!context.isCurrent() || !form.isConnected) {
      if (recheckOpenForm === recheckNamespace) {
        recheckOpenForm = null;
      }
      return;
    }
    if (!notReady || namespaceReading || document.hidden) {
      return;
    }
    namespaceReading = true;
    let namespace;
    let read = false;
    try {
      const namespaces = (await request("/namespaces", {
        revalidate: false,
        rereadOnResume: true,
      })) as Namespace[];
      namespace = namespaces.find((item) => item.id === namespaceId);
      read = true;
    } catch {
      // A failed read changes nothing on screen; the next check comes at the usual cadence.
    } finally {
      namespaceReading = false;
    }
    if (!context.isCurrent() || !form.isConnected) {
      return;
    }
    if (!read) {
      waitForNamespace();
      return;
    }
    // Start over renders from this context again. A complete list without the Namespace is an
    // answer too: it stops the wait instead of leaving the last status shown.
    if (namespace) {
      context.namespace = namespace;
    }
    context.namespaceMissing = !namespace;
    const next = createNamespaceState(context);
    if (next?.note !== notReady?.note) {
      notReady = next;
      // Swap the note in place and keep its height, so the field being edited below it does not
      // jump mid-edit (finding 2024). A ready Namespace says so where the warning was.
      const replacement = next ? namespaceNote(next) : namespaceReadyNote();
      if (notReadyNote) {
        replacement.style.minHeight = `${notReadyNote.getBoundingClientRect().height}px`;
        // A new width reflows the form anyway; the reserved space would then only stay empty.
        window.addEventListener("resize", () => replacement.style.removeProperty("min-height"), {
          once: true,
        });
        notReadyNote.replaceWith(replacement);
      }
      notReadyNote = replacement;
      updateControls();
    }
    waitForNamespace();
  };
  const waitForNamespace = () => {
    if (namespaceTimer === undefined && !namespaceReading && namespaceGateShown()) {
      namespaceTimer = setTimeout(() => {
        namespaceTimer = undefined;
        if (namespaceGateShown()) {
          void recheckNamespace();
        }
      }, NAMESPACE_RECHECK_MS);
    }
  };
  if (notReady) {
    onRefocus(recheckNamespace);
    // A retained form comes back with its timer stopped: recheck as on a refocus.
    context.onResume?.(() => {
      onRefocus(recheckNamespace);
      void recheckNamespace();
    });
  }
  // A Preset's binding, or the service account token this form saved, fixes the harness.
  const credentialLocksHarness = () =>
    binding?.method === "runtime" ||
    ((binding?.method ?? authMethod.value) === "codex_pat" && Boolean(binding || savedSecret));
  // Kubernetes Compute refuses a Dedicated Agent it cannot place with "Dedicated Agents need
  // <setting> …" and then advises Embedded OpenClaw (finding 2391). Where this form cannot select
  // it (a Preset's binding, a saved service account token or a saved Configuration fixes the
  // harness to Codex, or the installation's Sandbox Driver refuses Embedded execution), quote only
  // the requirement, as for a Sandbox Driver's setting refusal (findings 2392, 2396). A Compute
  // Driver's refusal of an operator-managed binding names what an operator changes instead.
  const followableRefusal = (text: string) => {
    if (binding?.method === "runtime" && text.startsWith(HARNESS_AUTH_REFUSAL)) {
      return runtimeBindingRefusal(text);
    }
    return !text.startsWith(PLACEMENT_REFUSAL) ||
      (!(capabilityDiscoveryDone && !openclawModeUsable("embedded")) &&
        (harness.value === "openclaw" || !(savedConfiguration || credentialLocksHarness())))
      ? text
      : `${settingRequirement(text)} Ask an operator to configure it.`;
  };
  // The Installation's capabilities do not say whether its Compute Driver delivers an
  // operator-managed Preset binding (Kubernetes Compute does not), so Agent save's own check
  // answers that once the capabilities are read. A refusal there holds for every value this form
  // can change, so the form refuses the Preset up front, as it does when a Sandbox Driver refuses
  // Embedded execution (finding 2427). Create Agent's preflight stays the authority.
  let runtimeBindingRefused: string | undefined;
  let runtimeBindingChecked = false;
  async function checkRuntimeBinding() {
    const values = parseObject(configuration);
    if (
      runtimeBindingChecked ||
      binding?.method !== "runtime" ||
      savedConfiguration ||
      savedAgent ||
      sandboxDriverUnavailable ||
      !openclawModeUsable(mode.value) ||
      values === undefined
    ) {
      return;
    }
    runtimeBindingChecked = true;
    try {
      await request(`${namespacePath(namespaceId)}/agents/validate`, {
        method: "POST",
        expectedStatus: 204,
        body: {
          configuration: { kind: "agent", values },
          executionMode: mode.value,
          harnessAuth: binding,
        },
      });
    } catch (error) {
      const refusal = requestFailure(error).serverMessage ?? "";
      if (context.isCurrent() && refusal.startsWith(HARNESS_AUTH_REFUSAL)) {
        runtimeBindingRefused = runtimeBindingRefusal(refusal);
        updateControls();
      }
    }
  }
  // The Configuration JSON holds the refused channel reference, so the refusal shows once, under
  // it, and the caller moves focus there once the form is editable again (finding 2506). Returns
  // whether it did.
  function showChannelBindingRefusal(cause: unknown) {
    const refusal = channelBindingRefusal(cause);
    if (refusal === undefined) {
      return false;
    }
    configurationError.show(
      channelMissingBindingRefusal(refusal) ? `${refusal} ${CHANNEL_BINDING_FORM_REMEDY}` : refusal,
    );
    return true;
  }
  const updateControls = () => {
    setText(intro, introText(!repositories.unavailable()));
    const saved = Boolean(
      savedConfiguration || savedAgent || provisioningAttempt || completedOnForm,
    );
    const planLocked =
      pending ||
      Boolean(savedAgent) ||
      Boolean(provisioningAttempt) ||
      completedOnForm ||
      outcomeUnknown ||
      requestAdmitted;
    for (const node of form.querySelectorAll<
      HTMLInputElement | HTMLSelectElement | HTMLButtonElement | HTMLTextAreaElement
    >("button, input, select, textarea")) {
      if (repositories?.section.contains(node) || presetSection.contains(node)) {
        continue;
      }
      node.disabled = planLocked;
    }
    gatewayCredentialBindings.refresh();
    // Unsaved Agent fields remain editable after a known rejection; reuse the saved Configuration.
    for (const node of [
      configuration,
      nativeProvider,
      authMethod,
      model,
      modelChoice,
      harness,
      mode,
      reset,
    ]) {
      node.disabled ||= Boolean(savedConfiguration);
    }
    for (const node of actions.querySelectorAll("button")) {
      node.disabled = pending;
    }
    nativeAdmin.disabled ||= Boolean(savedConfiguration) || !nativeAdminAvailable;
    let nativeAdminHint =
      "Open this Agent in the browser after deployment. Agent operate permission allows chat; Agent administer permission also allows native administration.";
    if (!capabilityDiscoveryDone) {
      nativeAdminHint = "Browser chat availability depends on installation capabilities.";
    } else if (!nativeAdminAvailable) {
      nativeAdminHint =
        "Browser chat is not enabled on this installation. Ask an Installation administrator to enable it.";
    }
    setText(nativeAdminHelp, nativeAdminHint);
    if (!planLocked && capabilityDiscoveryDone && !nativeAdminAvailable) {
      nativeAdmin.checked = false;
    }
    if (pluginHarness !== harness.value) {
      resetPluginDiscovery();
    } else {
      pluginDiscovery.update();
    }
    pluginFields.setDisabled(planLocked);
    channelEditor.toggleAttribute("inert", planLocked || saved);
    proxyFieldsForControls?.setDisabled(planLocked || saved);
    channelEditor.setAttribute("aria-busy", pending ? "true" : "false");
    const usesPat = (binding?.method ?? authMethod.value) === "codex_pat";
    const usesOAuth = !binding && authMethod.value === "credential_source";
    if (usesOAuth && modelSourcePicker.creating) {
      modelCredentialSource = oauthLogin.source;
      modelCredentialSecret = oauthLogin.source;
    }
    oauthLogin.setActive(usesOAuth && modelSourcePicker.creating);
    oauthLogin.setDisabled(planLocked || saved);
    // Anthropic and a runtime binding fix the mode too; with a pending or saved form they keep it
    // natively disabled. The Codex harness lock is applied below, once its hint is set.
    const modeNativelyDisabled =
      mode.disabled || nativeProvider.value === "anthropic" || binding?.method === "runtime";
    // Why the harness choice is locked, without the request in flight: the hint must not change
    // while Create is pending, or it shifts the refusal the form just scrolled into view.
    const harnessChoiceLocked =
      saved || outcomeUnknown || requestAdmitted || credentialLocksHarness();
    harness.disabled ||= pending || harnessChoiceLocked;
    const dedicatedRefused = capabilityDiscoveryDone && !openclawModeUsable("dedicated");
    const nativeRefused = dedicatedRefused && harness.value === "openclaw";
    const embeddedRefused = capabilityDiscoveryDone && !openclawModeUsable("embedded");
    const openclawEmbeddedRefused = embeddedRefused && harness.value === "openclaw";
    const noOpenClawMode = nativeRefused && openclawEmbeddedRefused;
    const sandboxDriverOutage = capabilityDiscoveryDone && sandboxDriverUnavailable;
    // A selected Sandbox Driver refuses Embedded execution, so an Installation that lists Embedded
    // selects none, and that is exactly why Dedicated OpenClaw is refused (finding 2384).
    const noSandboxDriver =
      nativeRefused && !sandboxDriverOutage && openclawExecutionModes?.has("embedded") === true;
    dedicatedOption.disabled = nativeRefused;
    embeddedOption.disabled = embeddedRefused;
    nativeWorkersUnavailable.hidden =
      !nativeRefused || noOpenClawMode || mode.value !== "dedicated";
    const nativeWorkersReason = noSandboxDriver
      ? NO_SANDBOX_DRIVER_DEDICATED
      : NATIVE_WORKERS_UNAVAILABLE;
    if (nativeWorkersUnavailable.textContent !== nativeWorkersReason) {
      nativeWorkersUnavailable.textContent = nativeWorkersReason;
    }
    // A setting refusal names the setting to change, not another Sandbox Driver (finding 2373).
    // Its last sentence advises "Select Codex, or ask an operator to …"; quote only the
    // requirement when this form cannot select Codex: a Preset's binding locks the harness, or
    // Anthropic hides it (finding 2392). A saved or bound model credential also locks the
    // provider, so switching to OpenAI is not offered then either.
    const codexSelectable = !harnessChoiceLocked && nativeProvider.value !== "anthropic";
    const providerLocked = Boolean(savedSecret || savedCredentialSource) || hasBoundModelCredential;
    const dedicatedRefusalReason = dedicatedSettingRefusal
      ? `its settings refuse Dedicated OpenClaw. ${codexSelectable ? dedicatedSettingRefusal : settingRequirement(dedicatedSettingRefusal)}`
      : "it cannot run Dedicated OpenClaw.";
    // What a reader without an operator-managed Preset can do when no OpenClaw mode is usable.
    let noOpenClawAdvice = "";
    if (!dedicatedSettingRefusal) {
      noOpenClawAdvice =
        " Choose OpenAI with the Codex harness, or ask an Installation administrator to select a Sandbox Driver that can provision dedicated OpenClaw, with a runtime that has native worker support.";
    } else if (!codexSelectable) {
      // Anthropic hides Codex: name the provider switch the Driver's advice leaves out, when the
      // form still allows it.
      noOpenClawAdvice =
        harnessChoiceLocked || providerLocked
          ? " Ask an operator to change that setting."
          : " Choose OpenAI with the Codex harness, or ask an operator to change that setting.";
    }
    const modeRefusal = sandboxDriverOutage
      ? SANDBOX_DRIVER_OUTAGE
      : noOpenClawMode
        ? binding?.method === "runtime"
          ? `OpenClaw is unavailable on this installation: its selected Sandbox Driver refuses Embedded execution, and ${dedicatedRefusalReason} This Preset's operator-managed credentials require OpenClaw. Ask an Installation administrator, or start without a Preset.`
          : `OpenClaw is unavailable on this installation: its selected Sandbox Driver refuses Embedded execution, and ${dedicatedRefusalReason}${noOpenClawAdvice}`
        : openclawEmbeddedRefused && mode.value === "embedded"
          ? binding?.method === "runtime"
            ? "This Preset's operator-managed credentials require Embedded OpenClaw, which this installation refuses because it selects a Sandbox Driver. Ask an Installation administrator, or start without a Preset."
            : nativeProvider.value === "anthropic"
              ? "Anthropic uses Embedded OpenClaw, which this installation refuses because it selects a Sandbox Driver. Choose OpenAI to use Dedicated execution."
              : "Embedded OpenClaw is unavailable: this installation selects a Sandbox Driver, which requires Dedicated execution. Select Dedicated under Runtime details."
          : (runtimeBindingRefused ?? "");
    if (openclawModeUnavailable.textContent !== modeRefusal) {
      openclawModeUnavailable.textContent = modeRefusal;
    }
    openclawModeUnavailable.hidden = !modeRefusal;
    const modeUnavailable = selectedModeUnavailable();
    runtimeModeSummary.textContent = modeUnavailable
      ? " · Execution mode unavailable"
      : ` · ${mode.value === "dedicated" ? "Dedicated" : "Embedded"}`;
    const modeHint = form.querySelector<HTMLElement>("#execution-mode-hint");
    if (modeHint) {
      modeHint.textContent = sandboxDriverOutage
        ? "Codex and OpenClaw are unavailable while this installation's Sandbox Driver is unavailable."
        : embeddedRefused && dedicatedRefused
          ? "Codex uses Dedicated execution. OpenClaw is unavailable on this installation. Slack requires Codex."
          : noSandboxDriver
            ? "Codex uses Dedicated execution. Dedicated OpenClaw is unavailable because this installation selects no Sandbox Driver. Slack requires Codex."
            : nativeRefused
              ? "Codex uses Dedicated execution. Dedicated OpenClaw is unavailable because this installation has no Sandbox Driver that can provision it, or its OpenClaw runtime lacks native worker support. Embedded OpenClaw works only when the installation selects no Sandbox Driver. Slack requires Codex."
              : embeddedRefused
                ? "Codex uses Dedicated execution. This installation selects a Sandbox Driver, so OpenClaw uses Dedicated execution too. Slack requires Dedicated execution."
                : "Codex uses Dedicated execution. OpenClaw uses Dedicated execution with a Sandbox Driver that provisions it, and Embedded execution without a Sandbox Driver. Slack requires Dedicated execution.";
    }
    // Codex fixes Dedicated execution, and the hint says so: the select stays in the Tab order,
    // described by it, so a keyboard reader reaches why (finding 2945).
    setUnavailable(mode, !modeNativelyDisabled && harness.value === "codex", modeHint);
    if (modeNativelyDisabled) {
      mode.disabled = true;
    }
    if (capabilitiesSettled()) {
      let nextStatus = "";
      if (!savedAgent && namespaceRefusesAgents()) {
        nextStatus = notReady?.missing
          ? "Create Agent is unavailable until you choose another Namespace."
          : namespaceEnded()
            ? "This Namespace cannot hold new Agents, so Create Agent is unavailable."
            : "Create Agent is unavailable until this Namespace is ready.";
      } else if (!modeUnavailable && notReady && !savedCredentialSource && usesManagedStatic()) {
        nextStatus =
          "Credential Sources require a ready Namespace. Saving the Agent is unavailable until then.";
      } else if (!modeUnavailable && repositories.scoped()) {
        if (!repositories.hasValidSelection()) {
          nextStatus = repositories.permissionConflict()
            ? "Resolve the permission mismatch in Repositories before saving the Agent draft."
            : "Select a GitHub App Client and approved repository access before saving the Agent draft.";
        } else {
          nextStatus = repositories.bindings().length
            ? "Save the Agent and its GitHub access as a draft. OCE prepares the credential Source when you deploy."
            : "Save this account on the draft. The Agent has no GitHub access until an editor selects repositories and the draft is deployed.";
        }
      } else if (!modeUnavailable && directCredentialSources.hasRows()) {
        // Direct rows take the draft path even where the Installation provisions on create.
        nextStatus =
          "This Agent will be saved as a draft with its direct API credentials. Deploy it from the Agent page after creation.";
      } else if (!modeUnavailable) {
        nextStatus = shouldProvision()
          ? notReady
            ? "Dedicated Agents are provisioned and deployed when created, so this Namespace must be ready first. Create Agent is unavailable until then."
            : "Dedicated Agents are provisioned and deployed when created."
          : presetModelSource || usesManagedStatic() || usesExistingModelSource()
            ? "This Agent will be saved as a draft with its Credential Source. Deploy it from the Agent page after creation."
            : capabilitiesUnreadable
              ? // Without the Installation's capabilities, deploying may need an administrator.
                "Agents you create here are saved as drafts for later deployment."
              : mode.value === "embedded"
                ? "Embedded Agents are saved as drafts. Deploy them from the Agent page after creation."
                : "This installation creates draft Agents for later deployment.";
      }
      if (capabilityStatus.textContent !== nextStatus) {
        capabilityStatus.textContent = nextStatus;
      }
    }
    // The harness hint states what this Agent will run; Runtime details keep the installation's
    // conditions (finding 1904).
    const harnessOutcome = () => {
      const anthropic = nativeProvider.value === "anthropic";
      if (harness.value === "codex") {
        // "Will run" only once the Installation's capabilities are known.
        return anthropic
          ? "This Agent cannot run Codex: Codex requires OpenAI."
          : capabilityDiscoveryDone
            ? "This Agent will run Codex with Dedicated execution."
            : "Codex requires OpenAI and Dedicated execution.";
      }
      if (!capabilityDiscoveryDone) {
        return "OpenClaw is available for both providers. With OpenAI its execution mode depends on the installation's Sandbox Driver; Anthropic uses Embedded OpenClaw.";
      }
      if (noOpenClawMode) {
        return dedicatedSettingRefusal
          ? "OpenClaw is unavailable on this installation: its selected Sandbox Driver refuses Embedded execution, and its settings refuse Dedicated OpenClaw."
          : "OpenClaw is unavailable on this installation: its selected Sandbox Driver refuses Embedded execution, and it cannot run Dedicated OpenClaw.";
      }
      const runtime = `${mode.value === "dedicated" ? "Dedicated" : "Embedded"} execution`;
      if (anthropic && mode.value !== "embedded") {
        return `This Agent cannot run OpenClaw with ${runtime}: Anthropic requires Embedded OpenClaw.`;
      }
      if (modeUnavailable) {
        return `This Agent cannot run OpenClaw with ${runtime} on this installation.`;
      }
      // Name Codex only when the reader can still choose it. Why Dedicated OpenClaw is refused
      // stays under Runtime details, so it is said once (finding 2404).
      const reason = anthropic
        ? " Anthropic requires Embedded OpenClaw."
        : nativeRefused && !harnessChoiceLocked
          ? " Choose Codex for Dedicated execution."
          : "";
      return `This Agent will run OpenClaw with ${runtime}.${reason}`;
    };
    nativeHarnessWarning.hidden =
      harness.value !== "openclaw" || mode.value !== "dedicated" || nativeRefused;
    codexOption.hidden = nativeProvider.value === "anthropic";
    codexOption.disabled = nativeProvider.value === "anthropic";
    harnessHint.textContent =
      harnessChoiceLocked && usesPat
        ? "This saved service account token requires Codex. Create a new draft without a Preset to use OpenClaw with an API key."
        : sandboxDriverOutage
          ? "Codex and OpenClaw are unavailable right now: this installation's Sandbox Driver is unavailable."
          : harnessOutcome();
    if (binding?.method === "runtime") {
      harnessHint.textContent =
        "This Preset's operator-managed credentials require the OpenClaw harness.";
    }
    if (
      capabilityDiscoveryDone &&
      codexSelectable &&
      !harness.disabled &&
      !sandboxDriverOutage &&
      !modeUnavailable &&
      !(dedicatedRefused && embeddedRefused)
    ) {
      const plugins = objectFields(parseObject(configuration)?.plugins);
      const entry = objectFields(objectFields(plugins.entries).codex);
      if (
        entry.enabled === false &&
        pluginIdsValid(plugins.allow) &&
        pluginIdsValid(plugins.deny) &&
        (entry.config === undefined ||
          (isObject(entry.config) &&
            (entry.config.appServer === undefined || isObject(entry.config.appServer))))
      ) {
        harnessHint.textContent +=
          " Switching harnesses keeps the Codex plugin disabled in this draft. If this draft can be deployed, Dedicated Codex enables it at runtime.";
      }
    }
    nativeProvider.disabled ||= providerLocked;
    authMethod.disabled ||= Boolean(savedSecret || savedCredentialSource);
    apiKeyOption.textContent =
      nativeProvider.value === "anthropic" ? "Anthropic API key" : "OpenAI API key";
    patOption.hidden = harness.value !== "codex";
    patOption.disabled = harness.value !== "codex";
    oauthOption.hidden = harness.value !== "codex";
    oauthOption.disabled = harness.value !== "codex";
    const managedStatic = usesManagedStatic();
    const existingSource = usesExistingModelSource();
    credentialLabel.textContent = usesPat ? "Service account token" : "API key";
    modelCredentialField.hidden = Boolean(
      binding || passwordAuth || managedStatic || existingSource || usesOAuth,
    );
    transientCredentialField.hidden =
      usesOAuth || existingSource || (!passwordAuth && !managedStatic);
    let modelSourcePurpose: ModelSourcePurpose = "openai";
    if (usesOAuth) {
      modelSourcePurpose = "builtin_codex";
    } else if (usesPat) {
      modelSourcePurpose = "codex-pat";
    } else if (canUseEmbeddedStatic()) {
      modelSourcePurpose = "embedded";
    }
    modelSourcePicker.setAddNewLabel(usesOAuth ? "Sign in with OAuth" : "Add new credential…");
    modelSourcePicker.setAddNewDisabled(Boolean(savedConfiguration));
    modelSourcePicker.setActive(usesModelSourcePicker(), modelSourcePurpose);
    modelSourcePicker.setDisabled(
      planLocked || Boolean(savedAgent || savedCredentialSource || savedSecret),
    );
    let hint = "";
    if (harness.value === "openclaw" && mode.value === "embedded") {
      if (presetModelSource || (!binding && canUseEmbeddedStatic())) {
        hint = EMBEDDED_SOURCE_HINT;
      } else if (!binding && capabilityDiscoveryDone && nativeProvider.value === "openai") {
        hint =
          "This Installation has not reported model Credential Source delivery for Embedded execution.";
      }
    } else if (existingSource && harness.value === "codex" && !usesPat && !usesOAuth) {
      hint = CODEX_SOURCE_DESTINATION_HINT;
    }
    modelSourceHint.textContent = hint;
    modelSourceHint.hidden = !hint;
    newCredentialHelp.textContent = managedStatic
      ? "This credential will be saved for reuse and bound to the Agent."
      : "Stores the model credential as a Namespace Secret.";
    savePatForDiscovery.hidden =
      !usesPat || !managedStatic || Boolean(savedCredentialSource || savedSecret);
    updatePatEnrollment();
    if (!ownsSecretRecovery()) {
      clearSecretConflictFeedback();
      alternateSecretField.hidden = true;
      alternateSecretName.required = false;
    }
    clearSupersededSecretConflict();
    secretConflictRecovery.hidden = secretNameConflict === null || outcomeUnknown;
    modelCredentialField.querySelector("label")!.textContent = usesPat
      ? "Service account token Secret"
      : "API key Secret";
    modelCredentialPicker.setRequired(
      !binding && !passwordAuth && !managedStatic && !existingSource && !usesOAuth,
    );
    modelCredentialPicker.setDisabled(
      planLocked ||
        Boolean(
          binding ||
          passwordAuth ||
          managedStatic ||
          existingSource ||
          usesOAuth ||
          savedConfiguration ||
          savedCredentialSource ||
          // A restored password-Preset form names the Secret it saved; a retry must use it.
          savedSecret,
        ),
    );
    if (usesPat) {
      apiKey.placeholder = "at-…";
      credentialHelp.replaceChildren(
        "Use a workspace service account token for dedicated Codex. In ",
        element(
          "a",
          { href: "https://admin.openai.com/", target: "_blank", rel: "noopener noreferrer" },
          "OpenAI admin",
        ),
        ", choose your workspace, open Service accounts, and create a token with Codex scope.",
      );
    } else if (nativeProvider.value === "openai") {
      apiKey.placeholder = "sk-…";
      credentialHelp.replaceChildren(
        "Use an OpenAI API key with API billing. ",
        element(
          "a",
          {
            href: "https://platform.openai.com/api-keys",
            target: "_blank",
            rel: "noopener noreferrer",
          },
          "Create an API key",
        ),
        ".",
      );
    } else {
      apiKey.placeholder = "sk-ant-…";
      credentialHelp.textContent = "Use an Anthropic API key for embedded OpenClaw.";
    }
    apiKey.required = Boolean(
      (passwordAuth || managedStatic) &&
      !usesOAuth &&
      !existingSource &&
      !savedCredentialSource &&
      !savedSecret,
    );
    apiKey.disabled ||= Boolean(
      savedSecret ||
      savedCredentialSource ||
      binding ||
      usesOAuth ||
      existingSource ||
      (!passwordAuth && !managedStatic),
    );
    startOver.disabled =
      pending || outcomeUnknown || saved || Boolean(savedSecret || savedCredentialSource);
    // Shown only while it can act, so no unavailable action sits in the refusal.
    changePresetVariables.hidden = startOver.disabled;
    // A Preset replaces the form, so it is chosen only while Start over could be.
    presets.setLocked(startOver.disabled);
    if (useModelChoices) {
      choiceField.hidden = manualModel;
      modelField.hidden = !manualModel;
      model.required = manualModel;
      modelChoice.required = !manualModel;
      toggleModel.textContent = manualModel
        ? "Choose a model from the list"
        : "Enter model ID manually";
      toggleModel.disabled ||= Boolean(savedConfiguration);
    }
    reloadRepositories.disabled = pending || outcomeUnknown;
    startNewDraft.disabled = pending || outcomeUnknown;
    repositories.setDisabled(planLocked || repositoryRetryLocked());
    directCredentialSources.setDisabled(planLocked);
    const checkingSecret = modelCredentialPicker.pendingStatus();
    const submitUnavailable =
      Boolean(checkingSecret) ||
      (!savedAgent &&
        (repositoryRetryLocked() ||
          ((requiresRepositories() || repositories.scoped()) &&
            !repositories.hasValidSelection()) ||
          !repositories.isSettled() ||
          repositories.blocksCreate())) ||
      pending ||
      !gatewayCredentialBindings.valid() ||
      outcomeUnknown ||
      !capabilitiesSettled() ||
      permissionsReading ||
      credentialGrantRefused ||
      selectedModeUnavailable() ||
      (!savedAgent && (provisioningWaitsForNamespace() || namespaceRefusesAgents())) ||
      Boolean(provisioningAttempt) ||
      completedOnForm;
    setHidden(repositoryBlock, Boolean(savedAgent) || !repositories.blocksCreate());
    setHidden(
      repositoryDeploymentWarning,
      submitUnavailable ||
        saved ||
        planLocked ||
        !shouldProvision() ||
        !repositories.hasUncheckedScopedAccess(),
    );
    // Create Agent names why it waits: the status line above says so (finding 2007).
    let submitReason: HTMLElement | null = checkingSecret;
    if (
      !savedAgent &&
      capabilitiesSettled() &&
      (namespaceRefusesAgents() || (!selectedModeUnavailable() && provisioningWaitsForNamespace()))
    ) {
      submitReason = capabilityStatus;
    } else if (capabilityDiscoveryDenied && !capabilitiesUnreadable && !accessStatus.hidden) {
      // The refused Installation read's block above the form says why Create waits (finding 2092).
      submitReason = accessStatus;
    } else if (!savedAgent && repositories.scoped() && !repositories.hasValidSelection()) {
      submitReason = capabilityStatus;
    } else if (!repositoryBlock.hidden) {
      submitReason = repositoryBlock;
    } else if (!repositoryDeploymentWarning.hidden) {
      submitReason = repositoryDeploymentWarning;
    }
    if (submitReason) {
      submit.setAttribute("aria-describedby", submitReason.id);
    } else {
      submit.removeAttribute("aria-describedby");
    }
    // While that reason shows, an unavailable Create Agent stays in the Tab order (class of
    // finding 2899). Without one (a pending create, say) it stays natively disabled, even with
    // focus, as before.
    setUnavailable(submit, submitUnavailable && submitReason !== null, submitReason);
    if (submitUnavailable && submitReason === null) {
      submit.disabled = true;
    }
    retryProvisioning.hidden = createPending || !provisioningAttempt;
    retryProvisioning.disabled = pending || !provisioningAttempt;
    retryCapabilityDiscovery.hidden = !capabilityDiscoveryFailed || capabilityDiscoveryDenied;
    retryCapabilityDiscovery.disabled = pending;
    retryPermissionCheck.disabled = pending || permissionsReading;
    submit.hidden = credentialGrantRefused;
    submit.textContent = savedAgent
      ? "Retry credential access"
      : repositories.scoped()
        ? "Save Agent draft"
        : "Create Agent";
    submit.setAttribute("aria-busy", createPending ? "true" : "false");
    waitForNamespace();
    if (focusTakenName && !name.disabled) {
      focusTakenName = false;
      revealField(name);
      name.focus();
    }
  };
  // Every way Create's request ends clears its busy state, a navigation away included: the view
  // it leaves may still show as an inert preview.
  const endCreate = () => {
    createPending = false;
    submit.setAttribute("aria-busy", "false");
  };
  // The pressed control disables while its request runs. Keep focus on the line that reports
  // progress, then on the outcome, rather than drop it to the page (finding 1490). Focus the
  // reader moved elsewhere stays there. The line sits below a long form, so bring it into view
  // too: a focused refusal under the fold read as progress (finding 1862).
  function focusFeedbackLine(line: HTMLElement) {
    const active = document.activeElement;
    if (
      line.textContent &&
      (!active ||
        active === document.body ||
        ("disabled" in active && active.disabled) ||
        active === savedStatus ||
        active === feedback ||
        active === provisioningMeter.statusLine)
    ) {
      revealField(line);
      line.tabIndex = -1;
      line.focus({ preventScroll: true });
      line.scrollIntoView({ block: "nearest" });
    }
  }
  function updatePatEnrollment() {
    savePatForDiscovery.disabled =
      pending || outcomeUnknown || Boolean(notReady) || !name.value.trim() || !apiKey.value.trim();
  }

  async function enrollModelSource(agentName: string) {
    const sourceName = `${agentName.slice(0, 150)} model credential`;
    let preset: "openai" | "codex-pat" | undefined;
    if (!canUseEmbeddedStatic()) {
      preset = authMethod.value === "codex_pat" ? "codex-pat" : "openai";
    }
    const response = await request(`${namespacePath(namespaceId)}/credential-sources`, {
      method: "POST",
      expectedStatus: 201,
      body: {
        name: sourceName,
        type: "static",
        secret: apiKey.value,
        ...(preset === undefined ? {} : { config: { provider_preset: preset } }),
      },
    });
    apiKey.value = "";
    savedCredentialSource = createdStaticSource(response, namespaceId, sourceName, preset);
    return savedCredentialSource;
  }
  async function savePatSource() {
    if (savePatForDiscovery.hidden || savePatForDiscovery.disabled) {
      return;
    }
    // Saving locks the chooser, so resolve any unused selection first.
    if (presets.refuseUnused()) {
      return;
    }
    pending = true;
    feedback.textContent = "";
    updateControls();
    try {
      await enrollModelSource(name.value.trim());
      if (context.isCurrent()) {
        showSavedStatus();
      }
    } catch (cause) {
      const error = requestFailure(cause);
      if (error.status === 401) {
        apiKey.value = "";
        context.onExpired();
        return;
      }
      outcomeUnknown = ![400, 403, 404, 409, 429, 501].includes(error.status ?? 0);
      if (outcomeUnknown) {
        apiKey.value = "";
      }
      if (context.isCurrent()) {
        feedback.textContent = outcomeUnknown
          ? "The credential save could not be confirmed. Check Credential Sources before retrying."
          : describeFailure(error, {
              need: {
                task: "enrolling a service account token",
                grant: "Credential Source create on this Namespace",
              },
            });
      }
    } finally {
      pending = false;
      if (context.isCurrent()) {
        updateControls();
      }
    }
  }
  function showSavedStatus() {
    savedStatus.replaceChildren(
      ...[
        [
          savedSecret ? `Secret saved: ${savedSecret.id}.` : "",
          savedCredentialSource ? `Credential Source saved: ${savedCredentialSource.id}.` : "",
          savedConfiguration ? `Configuration saved: ${savedConfiguration.id}.` : "",
          savedAgent ? `Agent saved: ${savedAgent.id}.` : "",
          credentialGrantRefused ? "" : "Retries reuse these resources.",
          "Saved provider and Configuration settings are fixed.",
        ]
          .filter(Boolean)
          .join(" "),
        savedAgent
          ? link(" Open saved Agent", `agents/${savedAgent.id}?revision=draft`, context)
          : null,
      ].filter((node) => node !== null),
    );
  }
  if (savedSecret || savedCredentialSource || savedConfiguration) {
    showSavedStatus();
  }
  renderChannelEditor();
  async function loadInstallationCapabilities() {
    capabilityDiscoveryDone = false;
    capabilityDiscoveryFailed = false;
    capabilityDiscoveryDenied = false;
    capabilitiesUnreadable = false;
    permissionsUnknown = false;
    accessStatus.hidden = true;
    updateControls();
    try {
      const installation = (await request("/installation")) as {
        capabilities?: InstallationCapabilities;
      };
      if (!context.isCurrent()) {
        return;
      }
      applyCapabilities(installation.capabilities);
      // A readable Installation is an administrator's: without a permission answer, the form
      // goes on as allowed, and so do its repository choices. A known refusal (a kept draft a
      // Restriction now refuses) reads none and says why: nothing else on the form does.
      if (namespacePermissions?.agents?.create === false) {
        repositories.refuse(agentCreateDenied(namespacePermissions));
      } else {
        repositories.start();
      }
      afterCapabilities();
    } catch (error) {
      if (!context.isCurrent()) {
        return;
      }
      const { status } = requestFailure(error);
      if (status === 401) {
        context.onExpired();
        return;
      }
      capabilityDiscoveryFailed = true;
      // A denial is permanent for this account, so retrying the read cannot help.
      capabilityDiscoveryDenied = status === 403;
      if (capabilityDiscoveryDenied) {
        await settleRefusedCapabilities();
        return;
      }
      capabilityStatus.textContent = `Installation capabilities unavailable. ${message(error)} Retry before creating an Agent.`;
    } finally {
      if (context.isCurrent()) {
        updateControls();
      }
    }
  }
  function applyCapabilities(capabilities: InstallationCapabilities | undefined) {
    installationCapabilities = capabilities;
    applyPluginCapabilities();
    nativeAdminAvailable = capabilities?.nativeAdmin === true;
    nativeWorkersAvailable = capabilities?.nativeWorkers !== undefined;
    const openclawModes = capabilities?.openclaw?.executionModes;
    openclawExecutionModes = Array.isArray(openclawModes) ? new Set(openclawModes) : undefined;
    sandboxDriverUnavailable = capabilities?.openclaw?.sandboxDriverUnavailable === true;
    const settingRefusal = capabilities?.openclaw?.settingRefusals?.dedicated;
    dedicatedSettingRefusal =
      typeof settingRefusal === "string" && settingRefusal ? settingRefusal : undefined;
    oauthLogin.setOffered(deviceLoginOffered(capabilities));
    provisionableExecutionModes.clear();
    for (const executionMode of capabilities?.agentProvisioning?.executionModes ?? []) {
      provisionableExecutionModes.add(executionMode);
    }
    capabilityDiscoveryDone = true;
  }
  function afterCapabilities() {
    // A mode the form chose but the Installation refuses becomes the usable one, if any.
    if (
      openclawExecutionModes !== undefined &&
      modeDefaulted &&
      harness.value === "openclaw" &&
      !embeddedRequired() &&
      !savedConfiguration &&
      !openclawModeUsable(mode.value) &&
      openclawModeUsable(defaultOpenClawMode())
    ) {
      mode.value = defaultOpenClawMode();
      renderChannelEditor();
    }
    void checkRuntimeBinding();
  }
  // After a refused Installation read, the permission answer decides. A member the Namespace lets
  // create Agents goes on without the Installation's capabilities (UX plan A2); only an explicit
  // grant does. An unknown answer says the check failed and offers a retry of it (finding 2110).
  // A known denial shows what a fresh load with that answer shows: the refusal instead of the form
  // (finding 2908). A form that already saved resources keeps them in view, under the same refusal.
  async function settleRefusedCapabilities() {
    const create = namespacePermissions?.agents?.create;
    permissionsUnknown = typeof create !== "boolean";
    capabilityStatus.textContent = "";
    if (create === true) {
      capabilitiesUnreadable = true;
      showAccess("info", memberAccess);
      repositories.start();
      await loadNamespaceCapabilities();
      return;
    }
    if (permissionsUnknown) {
      showAccess("warning", PERMISSIONS_UNREAD);
    } else if (!savedSecret && !savedCredentialSource && !savedConfiguration && !savedAgent) {
      context.permissions = namespacePermissions;
      renderCreateAgent(context);
    } else {
      showAccess("danger", agentCreateDenied(namespacePermissions));
      // The block above gives the reason; the held repository line no longer waits for anything.
      repositories.refuse();
    }
  }
  // A member cannot read the Installation, so the Namespace answers the capabilities Agent create
  // needs. A failed read leaves the form
  // as it was without them: the preflight and Agent create still decide.
  async function loadNamespaceCapabilities() {
    try {
      const answer = (await request(`${namespacePath(namespaceId)}/agent-capabilities`)) as {
        capabilities?: InstallationCapabilities;
      };
      if (!context.isCurrent()) {
        return;
      }
      applyCapabilities(answer.capabilities);
      afterCapabilities();
    } catch (error) {
      if (context.isCurrent() && requestFailure(error).status === 401) {
        context.onExpired();
      }
    } finally {
      if (context.isCurrent()) {
        updateControls();
      }
    }
  }
  async function rereadPermissions() {
    operateAnswer.reset();
    permissionsReading = true;
    showAccess("info", "Checking your permissions in this Namespace…");
    updateControls();
    try {
      namespacePermissions = (await request(
        `${namespacePath(namespaceId)}/permissions`,
      )) as Permissions;
      // Start over renders from this context: it keeps the answer instead of asking again.
      context.permissions = namespacePermissions;
    } catch (error) {
      if (context.isCurrent() && requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
    } finally {
      permissionsReading = false;
    }
    if (!context.isCurrent()) {
      return;
    }
    // The pressed retry was disabled while the check ran: it takes focus back when the check
    // failed again; once answered it hides and the answer takes focus rather than the page.
    const active = document.activeElement;
    const focusOutcome = !active || active === document.body || active === retryPermissionCheck;
    await settleRefusedCapabilities();
    if (!context.isCurrent()) {
      return;
    }
    if (!form.isConnected) {
      // The refusal replaced the form: it is the answer.
      const refusal = context.view.querySelector<HTMLElement>(".state-panel");
      if (focusOutcome && refusal) {
        refusal.tabIndex = -1;
        refusal.focus({ preventScroll: true });
        refusal.scrollIntoView({ block: "nearest" });
      }
      return;
    }
    updateControls();
    if (focusOutcome) {
      const outcome = accessActions.hidden ? accessStatus : retryPermissionCheck;
      if (outcome === accessStatus) {
        accessStatus.tabIndex = -1;
      }
      outcome.focus({ preventScroll: true });
      outcome.scrollIntoView({ block: "nearest" });
    }
  }
  void loadInstallationCapabilities();
  async function submitProvisioningAttempt(attempt: ProvisioningAttempt, retryUrl?: string) {
    // A retry of a job known to have failed. Read before the request: an admitted first
    // attempt also gains a retry URL, and after an unknown outcome the job may have
    // succeeded (recovering), so a refusal there must keep the request ID to recover it.
    const viaRetry = retryUrl !== undefined;
    const retrying = viaRetry && !outcomeUnknown;
    const recovering = viaRetry && outcomeUnknown;
    pending = true;
    outcomeUnknown = false;
    updateControls();
    feedback.textContent = "";
    let mutationStarted = false;
    let refusedInConfiguration = false;
    try {
      mutationStarted = true;
      const finishing = finishProvisioningAttempt({
        request,
        progress: provisioningMeter,
        namespaceId,
        attempt,
        retryUrl,
        isCurrent: context.isCurrent,
      });
      focusFeedbackLine(provisioningMeter.statusLine);
      const { agentId, revisionId, tab } = await finishing;
      if (!context.isCurrent()) {
        return;
      }
      provisioningAttempt = null;
      repositories.recordSuccessfulSave();
      if (tab === undefined) {
        // The deployment read was refused, so Create does not force the Agent's page open: the
        // completed line offers it, and the reader chooses. The form stays terminal: the Agent
        // exists, so a resubmit would only replay the finished request under the same ID.
        completedOnForm = true;
        provisioningMeter.offer(
          link("Open Agent", `agents/${agentId}?revision=${revisionId}&tab=configuration`, context),
        );
        return;
      }
      context.navigate(`agents/${agentId}?revision=${revisionId}&tab=${tab}`);
    } catch (cause) {
      const error = {
        ...requestFailure(cause),
        message: cause instanceof Error ? cause.message : "",
      };
      const terminal = cause instanceof ProvisioningFailure ? cause : undefined;
      if (error.status === 403) {
        // As after a refused Agent create below: the Secret fields read the answer again.
        operateAnswer.reset();
      }
      if (!context.isCurrent()) {
        return;
      }
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      outcomeUnknown =
        mutationStarted && !terminal && ![400, 403, 404, 409, 429].includes(error.status ?? 0);
      // A refused request that names its reason is shown as sent. An outage keeps Retry, since
      // the same request ID cannot duplicate the job, but leads with the reason instead of
      // "Outcome unknown" (finding 1609).
      const reason = namedRefusal(error);
      // The API refuses to retry a job whose Namespace or Agent lifecycle changed, that was
      // cancelled or handed off, or whose Secret was deleted; that job can never finish. A
      // refusal that names its reason is shown as sent; a race in the store can still
      // answer with the generic conflict text, which keeps the fixed sentence.
      const retryRefused = retrying && error.status === 409;
      const retryRefusal =
        error.serverMessage !== undefined && error.serverMessage !== GENERIC_CONFLICT
          ? error.serverMessage
          : "The provisioning job can no longer be retried.";
      // A deleted Secret, Credential source or ServiceAccount makes the request unrecoverable:
      // the API's refusal says to submit a new one, so the form unlocks for a fresh request
      // with a replacement. Every other refused retry keeps the admitted identity, because
      // the job may have finished.
      const unrecoverableRequest =
        error.status === 409 &&
        error.serverMessage?.endsWith("Submit a new Agent provisioning request.") === true;
      let detail;
      if (outcomeUnknown && attempt.statusUrl) {
        detail =
          "Outcome unknown after provisioning admission. Retry resumes the accepted provisioning job, or retries it if it failed. If the API refuses because the job finished, select Create Agent to resend the same request ID.";
      } else if (outcomeUnknown) {
        detail = `${reason ?? "Outcome unknown."} Retry resubmits the same request ID and saved references.`;
      } else if (terminal?.canRetry) {
        detail = `${error.message} Retry uses the accepted provisioning job.`;
      } else if (terminal?.neutralOutcome === "superseded") {
        detail = "A newer deployment took over before this one was ready.";
      } else if (terminal?.neutralOutcome === "stopped") {
        // A stopped Agent keeps its name and needs a deployment, not a repair or a new Agent.
        detail = `${error.message} Open this Agent and deploy ${terminal.job.revisionId ? "a new version" : "a version"} when you want it running.`;
      } else if (terminal?.agentUnknown) {
        // A Stop keeps the name, so do not only point at a new Agent.
        detail = `${error.message} If the Agent still exists, open it and deploy a version; otherwise select Create Agent to submit a new request.`;
      } else if (terminal?.job.revisionId) {
        // The deployment's message names its own next step, which is not always a new version
        // (finding 2537); the Agent page shows it with the failed version's recovery actions.
        detail = `${error.message} Open this Agent to see the failed version and its recovery actions.`;
      } else if (terminal?.failed) {
        detail = `${error.message} Select Create Agent to submit a new request.`;
      } else if (unrecoverableRequest) {
        // The API's refusal names the deleted resource and says to submit a new request; the
        // unlocked form lets the operator replace it and submit a fresh one.
        detail = `${retryRefusal} Replace the deleted resource, then select Create Agent to submit a new request.`;
      } else if (retryRefused) {
        // A refused retry keeps the admitted identity (the job may have finished), so the
        // resend recovers it instead of admitting a duplicate.
        detail = `${retryRefusal} Select Create Agent to resend the same request ID.`;
      } else if (error.status === undefined && error.message) {
        detail = error.message;
      } else if (recovering && error.status === 409) {
        detail =
          "The provisioning job can no longer be retried; it may have finished. Select Create Agent to resend the same request ID and open its result.";
      } else if (reason !== undefined && error.code !== "NAMESPACE_NOT_READY") {
        detail = followableRefusal(reason);
      } else {
        detail = followableRefusal(createRefusal(cause, mutationStarted));
      }
      const feedbackText = withRequestId(detail, error.requestId);
      // A job that ended keeps its final status (none once it failed: the error line says so);
      // any other progress line spoke for the request that just ended (finding 1490).
      if (!terminal) {
        provisioningMeter.reset();
      }
      // Admission's channel reference refusal names the Configuration JSON's setting.
      refusedInConfiguration = !terminal && !outcomeUnknown && showChannelBindingRefusal(cause);
      if (terminal?.neutralOutcome) {
        // Not an error: keep the guidance out of the error colour. Later messages replace the span.
        feedback.replaceChildren(
          element("span", { className: "provisioning-neutral" }, feedbackText),
        );
      } else {
        feedback.textContent = refusedInConfiguration ? "" : feedbackText;
        if (!refusedInConfiguration && !terminal && !outcomeUnknown) {
          offerPresetVariableChange(error.serverMessage);
        }
      }
      if (
        terminal?.job.revisionId &&
        terminal.job.agentId &&
        terminal.neutralOutcome !== "superseded"
      ) {
        feedback.append(
          link(
            " Open Agent and deployment details",
            `agents/${terminal.job.agentId}?revision=${terminal.job.revisionId}`,
            context,
          ),
        );
      } else if (
        (terminal?.neutralOutcome === "stopped" || terminal?.agentUnknown) &&
        terminal.job.agentId
      ) {
        feedback.append(link(" Open Agent", `agents/${terminal.job.agentId}`, context));
      }
      focusFeedbackLine(feedback);
      // Admission refuses a taken name; a job admitted alongside another with it fails with it.
      const admissionNameTaken =
        error.status === 409 && error.serverMessage === AGENT_NAME_CONFLICT;
      if (
        admissionNameTaken ||
        (terminal?.failed && !terminal.job.agentId && error.message === AGENT_NAME_CONFLICT)
      ) {
        markNameTaken();
      }
      // A 400 or a taken-name 409 to an unacknowledged request means the API never admitted it:
      // a resend of an admitted request returns that job before validation and the name check.
      requestAdmitted =
        attempt.acknowledged ||
        outcomeUnknown ||
        (requestAdmitted && error.status !== 400 && !admissionNameTaken);
      if (!outcomeUnknown && !terminal?.canRetry) {
        provisioningAttempt = null;
        // A refused retry may hide a finished job, so recovery resends the admitted identity:
        // the API returns that job instead of admitting a duplicate. A failed job keeps its
        // request ID server-side, so an edited form needs a fresh one; so does a resend the
        // API refuses as a different plan under the kept identity.
        const differentPlan =
          error.status === 409 && error.serverMessage === PROVISIONING_DIFFERENT_PLAN;
        if (terminal?.failed || differentPlan || unrecoverableRequest) {
          provisioningRequestId = createClientRequestId();
          requestAdmitted = false;
          if (unrecoverableRequest) {
            // The refusal names the deleted resource: drop the cached reference that matches
            // it, so the unlocked form submits a replacement instead of the deleted ID again.
            // The saved credential disables its inputs stickily, so they reset with it.
            const deleted = DELETED_PROVISIONING_RESOURCE.exec(error.serverMessage ?? "");
            if (deleted?.[1] === "Secret" && savedSecret && savedSecret.id === deleted[2]) {
              // Restoring a password Preset makes its saved Secret the selected credential.
              if (
                modelCredentialSource?.kind === "secret" &&
                modelCredentialSource.namespaceId === savedSecret.ref.namespaceId &&
                modelCredentialSource.id === savedSecret.id
              ) {
                modelCredentialSource = null;
                modelCredentialSecret = undefined;
                modelCredentialPicker.refresh();
              }
              savedSecret = undefined;
              authMethod.disabled = false;
              apiKey.disabled = false;
            }
            // Channel settings bind their own credentials into the Configuration the request
            // resubmits, so a deleted one is dropped the same way: the filtered record
            // leaves the unlocked form no missing ID to send again, and the re-rendered
            // editor shows the binding gone for the operator to replace. The pickers that
            // read the bindings follow the filtered record. Channel bindings are Credential
            // Sources since the credential cutover; a Secret match only covers a legacy draft.
            if (
              (deleted?.[1] === "Secret" || deleted?.[1] === "Credential source") &&
              Object.values(configurationSecretBindings).some(
                (channelBinding) => channelBinding.source.id === deleted[2],
              )
            ) {
              configurationSecretBindings = Object.fromEntries(
                Object.entries(configurationSecretBindings).filter(
                  ([, channelBinding]) => channelBinding.source.id !== deleted[2],
                ),
              );
              if (directoryUsesChannelSource) {
                directorySource = slackBotSource();
                const previous = directorySourcePicker;
                previous.setActive(false);
                directorySourcePicker = createDirectorySourcePicker();
                previous.field.replaceWith(directorySourcePicker.field);
                directorySourcePicker.setActive(
                  directoryApproversAvailable && !directorySetup.hidden,
                );
              }
              defaultApprovers.refreshDirectory();
              renderChannelEditor();
            }
          }
        }
        admittedAttempt = requestAdmitted && attempt.statusUrl ? attempt : undefined;
      }
      if (!terminal) {
        if (savedSecret || savedCredentialSource || savedConfiguration || savedAgent) {
          showSavedStatus();
        } else {
          savedStatus.textContent = "";
        }
      }
      // A job that names its Agent created one, which a kept draft must not create again.
      if (!terminal?.job.agentId) {
        keepDraftAfterRefusal();
      }
    } finally {
      // Every way an attempt ends clears the busy flag, the retry path included: its callback
      // sets createPending directly, and only this shared finally runs for a retried attempt.
      endCreate();
      if (context.isCurrent()) {
        pending = false;
        updateControls();
        if (refusedInConfiguration) {
          focusConfiguration();
        }
      }
    }
  }
  // Validate the planned login method before enrollment returns a Source ID.
  function plannedHarnessAuth(
    usesOAuth: boolean,
  ): HarnessAuthBinding | { method: "api_key" | "codex_pat" } | undefined {
    if (usesOAuth && !usesExistingModelSource()) {
      return undefined;
    }
    // The operator-managed runtime binding names no Secret, so it is sent as it is everywhere.
    if (binding?.method === "runtime") {
      return binding;
    }
    if (savedCredentialSource) {
      return { method: "credential_source", sourceId: savedCredentialSource.id };
    }
    if (usesExistingModelSource() && modelCredentialSource?.kind === "credential_source") {
      return { method: "credential_source", sourceId: modelCredentialSource.id };
    }
    if (usesManagedStatic()) {
      const method = binding?.method ?? authMethod.value;
      return method === "api_key" || method === "codex_pat" ? { method } : undefined;
    }
    if (binding) {
      return binding;
    }
    const source = passwordAuth ? savedSecret?.ref : modelCredentialSource;
    if (source?.kind === "secret") {
      return selectedHarnessAuth(authMethod.value, source);
    }
    return passwordAuth && (authMethod.value === "api_key" || authMethod.value === "codex_pat")
      ? { method: authMethod.value }
      : undefined;
  }
  form.addEventListener("keydown", (event) => {
    const { target } = event;
    if (
      event.key === "Enter" &&
      target instanceof HTMLInputElement &&
      target.form === form &&
      (event.isComposing || target.type === "radio" || target.type === "checkbox")
    ) {
      // Enter can submit the form while the user is composing text or choosing an option.
      event.preventDefault();
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    // A restored draft sets the name and files without an input event.
    checkName();
    if (ownsSecretRecovery() && !alternateSecretField.hidden) {
      alternateSecretName.setCustomValidity(namespaceNameProblem(alternateSecretName.value.trim()));
    }
    // The Workspace tab's check, naming the file; validateFields opens the Workspace files tab
    // to it (finding 2341).
    for (const [filename, input] of workspaceInputs) {
      input.setCustomValidity(workspaceFileProblem(filename, input.value));
    }
    // A Preset chosen and not used is not in this draft: the reader uses it or goes back first.
    if (presets.refuseUnused()) {
      return;
    }
    if (
      modelCredentialPicker.pendingStatus() ||
      pending ||
      !gatewayCredentialBindings.valid() ||
      outcomeUnknown ||
      provisioningAttempt ||
      completedOnForm ||
      credentialGrantRefused ||
      (!savedAgent && repositoryRetryLocked()) ||
      !capabilitiesSettled() ||
      selectedModeUnavailable() ||
      (!savedAgent && (provisioningWaitsForNamespace() || namespaceRefusesAgents())) ||
      // The console's own errors under each field, not the browser's bubble (UX plan C3). The
      // Preset chooser checks its own variables.
      !validateFields([...form.elements].filter((control) => !presetSection.contains(control)))
    ) {
      return;
    }
    const values = parseObject(configuration, configurationError);
    // Report Configuration first when both JSON drafts are invalid.
    if (values === undefined) {
      return;
    }
    const desiredPlugins = parseObject(plugins, pluginsError);
    if (desiredPlugins === undefined) {
      return;
    }
    const bindings = configurationSecretBindings;
    if (!savedAgent && !repositories.validate({ required: requiresRepositories() })) {
      revealField(repositories.section);
      repositories.section.focus();
      return;
    }
    if (!savedAgent && !directCredentialSources.validate()) {
      // The refused row can be on a hidden tab: show it, then focus it.
      revealField(directCredentialSources.section);
      directCredentialSources.validate();
      return;
    }
    if (!model.value.trim()) {
      feedback.textContent =
        "Choose an available model or enter a model ID before creating the Agent.";
      return;
    }
    const selected = configuredModelSelection(values);
    const primaryModel = modelPrimary(selected);
    const fallbackPrefixes =
      harness.value === "codex" ? ["openai/", "codex/"] : [`${nativeProvider.value}/`];
    // Bound Codex Presets may use either supported provider prefix; OpenClaw keeps its provider.
    const primaryPrefixes = hasBoundModelCredential
      ? fallbackPrefixes
      : [harness.value === "codex" ? "codex/" : `${nativeProvider.value}/`];
    if (
      (!binding || hasBoundModelCredential) &&
      !primaryPrefixes.some((prefix) => primaryModel === `${prefix}${model.value.trim()}`)
    ) {
      feedback.textContent =
        "Configuration must use the selected provider and model. Update the JSON or reset the template before saving.";
      focusConfiguration();
      return;
    }
    if (
      usesExistingModelSource() &&
      !canUseEmbeddedStatic() &&
      !modelSourceProvider(values, harness.value, mode.value)
    ) {
      configurationError.show(
        "The existing Credential Source cannot be used with this model provider or destination. Update the Configuration JSON or choose compatible authentication.",
      );
      focusConfiguration();
      return;
    }
    if (
      (!binding || hasBoundModelCredential) &&
      isObject(selected) &&
      isArray(selected.fallbacks) &&
      selected.fallbacks.some(
        (ref) =>
          typeof ref !== "string" ||
          !fallbackPrefixes.some((value) => ref.startsWith(value) && ref.length > value.length),
      )
    ) {
      feedback.textContent =
        "Fallback models must use the selected provider and execution mode. Update the Configuration JSON or reset the template before saving.";
      focusConfiguration();
      return;
    }
    if (
      usesCodexLogin() &&
      (nativeProvider.value !== "openai" || harness.value !== "codex" || mode.value !== "dedicated")
    ) {
      feedback.textContent =
        "Service account tokens and ChatGPT OAuth (Experimental) require OpenAI with the Codex harness and Dedicated execution. Update the Configuration JSON or reset the template before saving.";
      return;
    }
    if (nativeProvider.value === "anthropic" && mode.value !== "embedded") {
      feedback.textContent =
        "Anthropic requires Embedded execution. Update the execution mode or choose OpenAI.";
      return;
    }
    if (mode.value === "embedded" && hasEnabledChannel(values)) {
      feedback.textContent =
        "Channels require Dedicated execution. Select Dedicated under Runtime details or disable configured channels before creating the Agent.";
      return;
    }
    let networkProxy;
    try {
      networkProxy = networkProxyFields.read();
    } catch (error) {
      revealField(networkProxySection);
      networkProxyFields.showValidation(
        error instanceof Error ? error.message : "The Network proxy selection is invalid.",
      );
      return;
    }
    const repositoryBindings = repositories.bindings();
    const body = {
      name: name.value.trim(),
      executionMode: mode.value,
      ...(networkProxy === undefined ? {} : { networkProxy }),
      initialWorkspaceFiles: Object.fromEntries(
        workspaceInputs.map(([filename, input]) => [filename, input.value]),
      ),
      workspaceDefaultsId: WORKSPACE_DEFAULTS_ID,
      repositoryAccess: repositories.access(),
      ...(Object.keys(desiredPlugins).length ? { plugins: desiredPlugins } : {}),
      ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
      ...(agent.backendId ? { backendId: agent.backendId } : {}),
    };
    const usesOAuth = !binding && authMethod.value === "credential_source";
    if (
      !binding &&
      !savedCredentialSource &&
      ((!passwordAuth && !usesManagedStatic()) || usesOAuth || usesExistingModelSource()) &&
      modelCredentialSource?.kind !==
        (usesOAuth || usesExistingModelSource() ? "credential_source" : "secret")
    ) {
      if (usesExistingModelSource()) {
        feedback.textContent = "Choose an existing Credential Source before creating the Agent.";
      } else if (usesOAuth) {
        feedback.textContent = "Complete ChatGPT sign-in before creating the Agent.";
      } else {
        feedback.textContent = "Choose a model credential Secret before creating the Agent.";
      }
      return;
    }
    pending = true;
    createPending = true;
    clearSecretConflictFeedback();
    updateControls();
    feedback.textContent = "";
    // A typed key becomes a new Secret that the next requests bind. It gets no Secret operate
    // grant of its own, so where operate is denied on a readable Secret (granted per Secret)
    // they would refuse it after the Secret and Configuration were saved: refuse it first, as
    // the Preset's Create new Secret choice does (finding 2492). The answer is read fresh, so a
    // retry after an administrator's grant goes on.
    if (
      passwordAuth &&
      !usesExistingModelSource() &&
      !usesManagedStatic() &&
      !usesOAuth &&
      !savedSecret &&
      (await secretsOperateDenied({ fresh: true }))?.size
    ) {
      endCreate();
      if (context.isCurrent()) {
        feedback.textContent = NEW_SECRET_REFUSAL;
        focusFeedbackLine(feedback);
      }
      pending = false;
      updateControls();
      return;
    }
    // Before anything is saved, ask the API whether Agent create would refuse these plugin
    // selections or initial workspace files with this Configuration. A refusal then leaves the
    // whole form editable, the Configuration included, instead of a saved Configuration this
    // form can no longer change (finding 1863). Provisioning admits its plan in one request
    // before it saves a Configuration, with its own rules, so it needs no preflight, except
    // before this form saves credential material. The preflight checks the planned login method
    // so an Installation that cannot place a Dedicated Agent refuses it before custody.
    const plannedAuth = plannedHarnessAuth(usesOAuth);
    const savesFirst =
      !usesOAuth &&
      ((passwordAuth && !usesExistingModelSource() && !savedSecret) ||
        (!savedCredentialSource && usesManagedStatic()));
    if (
      !savedConfiguration &&
      !savedAgent &&
      (!shouldProvision() || (savesFirst && plannedAuth !== undefined))
    ) {
      try {
        await request(`${namespacePath(namespaceId)}/agents/validate`, {
          method: "POST",
          expectedStatus: 204,
          body: {
            name: body.name,
            // The bindings it saves with the values, so a channel token reference without one
            // is refused before anything is saved (finding 2319).
            configuration: { kind: "agent", values, secretBindings: bindings },
            executionMode: body.executionMode,
            ...(body.networkProxy === undefined ? {} : { networkProxy: body.networkProxy }),
            initialWorkspaceFiles: body.initialWorkspaceFiles,
            ...(body.plugins ? { plugins: body.plugins } : {}),
            ...(body.pluginApprovers ? { pluginApprovers: body.pluginApprovers } : {}),
            ...(plannedAuth ? { harnessAuth: plannedAuth } : {}),
          },
        });
      } catch (error) {
        endCreate();
        if (!context.isCurrent()) {
          return;
        }
        const failure = requestFailure(error);
        let refusedInConfiguration = false;
        if (failure.status === 401) {
          context.onExpired();
        } else {
          const nameTaken = failure.status === 409 && failure.serverMessage === AGENT_NAME_CONFLICT;
          const detail =
            error instanceof Error && error.name === "TimeoutError"
              ? "The configuration check timed out. Your entries are still here. Try Create Agent again."
              : nameTaken
                ? AGENT_NAME_CONFLICT
                : followableRefusal(
                    configurationSourceDenial(error) ??
                      namedRefusal(error) ??
                      rejectionMessage(error),
                  );
          refusedInConfiguration = showChannelBindingRefusal(error);
          feedback.textContent = refusedInConfiguration
            ? ""
            : withRequestId(detail, failure.requestId);
          if (!refusedInConfiguration && !nameTaken) {
            offerPresetVariableChange(failure.serverMessage);
          }
          // While the pressed control is still disabled, as after a save.
          focusFeedbackLine(feedback);
          if (nameTaken) {
            markNameTaken();
          }
        }
        pending = false;
        updateControls();
        if (refusedInConfiguration) {
          focusConfiguration();
        }
        return;
      }
      if (!context.isCurrent()) {
        endCreate();
        return;
      }
    }
    context.setDraftCapture(null);
    let mutationStarted = false;
    let creatingSecret = false;
    let creatingSource = false;
    const requestedSecretName = requestedModelSecretName();
    let refusedInConfiguration = false;
    try {
      if (
        passwordAuth &&
        !usesManagedStatic() &&
        !usesExistingModelSource() &&
        !usesOAuth &&
        !savedSecret
      ) {
        mutationStarted = true;
        creatingSecret = true;
        const result = await request(`${namespacePath(namespaceId)}/secrets`, {
          method: "POST",
          expectedStatus: 201,
          body: { name: requestedSecretName, value: apiKey.value },
        });
        apiKey.value = "";
        const secret = secretMetadata(result, namespaceId, requestedSecretName);
        if (!secret) {
          throw new Error("The create response did not identify the requested Secret.");
        }
        savedSecret = secret;
        creatingSecret = false;
        apiKey.required = false;
        if (!context.isCurrent()) {
          return;
        }
        showSavedStatus();
      }
      let harnessAuth: HarnessAuthBinding;
      if (savedCredentialSource) {
        harnessAuth = { method: "credential_source", sourceId: savedCredentialSource.id };
      } else if (usesManagedStatic()) {
        mutationStarted = true;
        creatingSource = true;
        const source = await enrollModelSource(body.name);
        creatingSource = false;
        if (!context.isCurrent()) {
          return;
        }
        showSavedStatus();
        harnessAuth = { method: "credential_source", sourceId: source.id };
      } else if (usesExistingModelSource() && modelCredentialSource?.kind === "credential_source") {
        harnessAuth = { method: "credential_source", sourceId: modelCredentialSource.id };
      } else {
        const selected = passwordAuth && !usesOAuth ? savedSecret?.ref : modelCredentialSource;
        harnessAuth = binding ?? selectedHarnessAuth(authMethod.value, selected);
      }
      if (!savedAgent && shouldProvision()) {
        const plan = {
          requestId: provisioningRequestId,
          ...(nativeAdmin.checked && nativeAdminAvailable ? { nativeAdmin: true } : {}),
          ...body,
          harnessAuth,
          configuration: {
            kind: "agent",
            values,
            ...(Object.keys(bindings).length ? { secretBindings: bindings } : {}),
          },
        };
        provisioningAttempt =
          admittedAttempt && sameValue(admittedAttempt.body, plan)
            ? admittedAttempt
            : { body: plan, acknowledged: false };
        admittedAttempt = undefined;
        await submitProvisioningAttempt(provisioningAttempt);
        return;
      }
      let credentialSources: AgentCredentialSourceBinding[] | undefined = [
        ...presetNonDirectSources,
        ...directCredentialSources.entries(),
      ];
      if (harnessAuth.method === "credential_source") {
        const { sourceId } = harnessAuth;
        if (!credentialSources.some((source) => source.sourceId === sourceId)) {
          credentialSources = [...credentialSources, { sourceId }];
        }
      }
      if (credentialSources.length === 0) {
        credentialSources = undefined;
      }
      if (!savedConfiguration) {
        mutationStarted = true;
        // Compare the values JSON can transmit, including -0 serialized as 0.
        const submittedValues: unknown = JSON.parse(JSON.stringify(values));
        const result = await request(`${namespacePath(namespaceId)}/configurations`, {
          method: "POST",
          expectedStatus: 201,
          body: {
            kind: "agent",
            values: submittedValues,
            ...(Object.keys(bindings).length ? { secretBindings: bindings } : {}),
          },
        }).catch((error: unknown) => {
          if (requestFailure(error).status === 403) {
            // The API names the exact collection or bound Source grant it refused.
            responseFields(error).refusal =
              configurationSourceDenial(error, bindings) ??
              (hasConfigurationSource(bindings)
                ? "Creating this Configuration needs Configuration create in the Namespace and operate on every bound credential."
                : CONFIGURATION_CREATE_REFUSED);
          }
          throw error;
        });
        if (!context.isCurrent()) {
          return;
        }
        const created = responseFields(result);
        // The API stores these values unchanged and makes the default Secret delivery explicit.
        const secretBindings = Object.fromEntries(
          Object.entries(bindings).map(([key, binding]) => [
            key,
            { ...binding, delivery: binding.delivery ?? { type: "env" as const } },
          ]),
        );
        if (
          typeof created.id !== "string" ||
          !created.id.trim() ||
          created.namespaceId !== namespaceId ||
          created.kind !== "agent" ||
          created.generation !== 1 ||
          !sameValue(created.values, submittedValues) ||
          !sameValue(created.secretBindings ?? {}, secretBindings)
        ) {
          throw new Error("The create response did not confirm the submitted Configuration.");
        }
        savedConfiguration = { id: created.id, secretBindings };
        showSavedStatus();
        renderChannelEditor();
      }
      let createdServicePrincipalId: string | undefined;
      if (!savedAgent) {
        mutationStarted = true;
        const agentBody = {
          ...body,
          harnessAuth,
          credentialSources,
          configurationId: savedConfiguration.id,
          ...(nativeAdmin.checked && nativeAdminAvailable
            ? { nativeAdmin: true, expectedConfigurationGeneration: 1 }
            : {}),
        };
        const created = responseFields(
          await request(`${namespacePath(namespaceId)}/agents`, {
            method: "POST",
            expectedStatus: 201,
            body: agentBody,
          }).catch((cause: unknown) => {
            if (repositoryBindings.length === 0 && requestFailure(cause).status === 403) {
              const exactSourceDenial =
                (usesExistingModelSource() && harnessAuth.method === "credential_source"
                  ? credentialSourceOperateDenial(cause, harnessAuth.sourceId)
                  : undefined) ?? configurationSourceDenial(cause, bindings);
              const reason = agentSaveAccessReason(namedDenial(cause), namespaceId, agentBody);
              const help =
                capabilitiesUnreadable && context.installationAdmin === false
                  ? askAdministratorTo("check your access")
                  : "Review grants and IAM Restrictions.";
              const retry = reason ? " If access changes, select Create Agent again here." : "";
              responseFields(cause).refusal = exactSourceDenial
                ? `Agent creation was refused. ${exactSourceDenial} If access changes, select Create Agent again here.`
                : `Agent creation was refused. ${reason ?? ACCESS_NOT_INCLUDED} ${help}${retry}`;
            }
            throw cause;
          }),
        );
        // The next step grants this principal access to the selected Secrets. Confirm the
        // response belongs to this create before using it, and leave an uncertain write locked.
        const { id, servicePrincipalId } = created;
        if (
          created.namespaceId !== namespaceId ||
          created.name !== body.name ||
          created.configurationId !== savedConfiguration.id ||
          typeof id !== "string" ||
          !id.trim() ||
          typeof servicePrincipalId !== "string" ||
          !servicePrincipalId.trim()
        ) {
          throw new Error("The Agent creation response did not identify the expected Agent.");
        }
        savedAgent = { id, name: body.name, configurationId: savedConfiguration.id };
        createdServicePrincipalId = servicePrincipalId;
        repositories.recordSuccessfulSave();
        if (!context.isCurrent()) {
          return;
        }
        showSavedStatus();
      }
      // Grant retries reread exact bindings, so uncertain model or channel grants never recreate the Agent.
      mutationStarted = false;
      const credential =
        savedSecret ??
        modelCredentialSecret ??
        presetExistingSecret ??
        (boundSource?.kind === "secret" ? boundSource : undefined);
      const modelSecret = credential && "ref" in credential ? credential.ref : credential;
      const modelGrant: CredentialReference | undefined =
        harnessAuth.method === "credential_source" && mode.value === "dedicated"
          ? { kind: "credential_source", namespaceId, id: harnessAuth.sourceId }
          : modelSecret?.kind === "secret"
            ? modelSecret
            : undefined;
      const directSourceGrants: CredentialReference[] = (credentialSources ?? [])
        .filter((entry) => entry.environment !== undefined)
        .map((entry) => ({ kind: "credential_source", namespaceId, id: entry.sourceId }));
      const needsCredentialAccess = modelGrant || directSourceGrants.length > 0;
      // A member's deploy writes these grants (RFC-0026), so only an administrator grants here.
      if (needsCredentialAccess && context.installationAdmin !== false) {
        // IAM binds a credential to a principal, not to an Agent ID. Confirm the principal on
        // the saved Agent before granting access. An explicit retry reads that same Agent again;
        // it never reuses a principal from a create response we could not confirm.
        const agentPath = `${namespacePath(namespaceId)}/agents/${encodeURIComponent(savedAgent.id)}`;
        const current = responseFields(await request(agentPath, { expectedStatus: 200 }));
        if (!context.isCurrent()) {
          return;
        }
        const { servicePrincipalId } = current;
        if (
          current.id !== savedAgent.id ||
          current.namespaceId !== namespaceId ||
          current.name !== savedAgent.name ||
          current.configurationId !== savedAgent.configurationId ||
          current.status !== "active" ||
          typeof servicePrincipalId !== "string" ||
          !servicePrincipalId.trim() ||
          (createdServicePrincipalId !== undefined &&
            servicePrincipalId !== createdServicePrincipalId)
        ) {
          feedback.textContent =
            "The Agent was saved, but its service principal could not be confirmed. This attempt did not grant credential access. Select Retry credential access to check the saved Agent again.";
          focusFeedbackLine(feedback);
          return;
        }
        const grantAgent = { servicePrincipalId };
        if (modelGrant) {
          await ensureCredentialOperateBinding(context, grantAgent, modelGrant);
        }
        for (const directGrant of directSourceGrants) {
          await ensureCredentialOperateBinding(context, grantAgent, directGrant);
        }
      }
      if (context.isCurrent()) {
        context.navigate(`agents/${savedAgent.id}?revision=draft`);
      }
    } catch (cause) {
      const error = requestFailure(cause);
      if (error.status === 403) {
        // A refused create may follow a revoked grant: the Secret fields read the answer again
        // when they next open (finding 2469), as the Agent page does after a refused save.
        operateAnswer.reset();
      }
      const knownRejection = [400, 403, 404, 409, 429].includes(error.status ?? 0);
      outcomeUnknown = mutationStarted && !knownRejection && error.status !== 401;
      if (
        (creatingSecret || creatingSource) &&
        (outcomeUnknown || !context.isCurrent() || error.status === 401)
      ) {
        apiKey.value = "";
      }
      if (!context.isCurrent()) {
        return;
      }
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      const confirmedSecretConflict =
        creatingSecret &&
        error.status === 409 &&
        error.code === "RESOURCE_CONFLICT" &&
        error.serverMessage ===
          "A Secret with this name already exists in this Namespace. Choose a different name.";
      if (confirmedSecretConflict) {
        secretNameConflict = requestedSecretName;
        secretConflictMessage.textContent = withRequestId(
          `A Secret named "${requestedSecretName}" already exists in this Namespace. Choose an existing Secret or use another Secret name. Other draft fields stay unchanged.`,
          error.requestId,
        );
        secretConflictRecovery.hidden = false;
      }
      // A refused grant on a saved Agent shows this text only to an Installation administrator (a
      // member sees MEMBER_GRANT_REFUSED below), so its denial names nobody to ask (finding 2113).
      const detail =
        creatingSource && outcomeUnknown
          ? "Credential Source creation has an unknown outcome. Check Credential Sources before taking another action."
          : savedAgent
            ? `The Agent was created, but credential access is not confirmed. ${administratorMessage(cause)} Retry credential access, or open the saved Agent and check access to its model and channel credentials.`
            : confirmedSecretConflict
              ? ""
              : error.status === 409 && savedConfiguration && error.code !== "NAMESPACE_NOT_READY"
                ? error.serverMessage === AGENT_NAME_CONFLICT
                  ? AGENT_NAME_CONFLICT
                  : // A typed conflict names the setting or state that refused the create.
                    describeFailure(cause, {
                      mutation: mutationStarted,
                      conflict: "Agent creation conflicts with the saved state.",
                      next: "Check the Agent name and selections, then try again.",
                    })
                : followableRefusal(
                    (hasConfigurationSource(bindings) && error.status === 409
                      ? namedRefusal(cause)
                      : undefined) ?? createRefusal(cause, mutationStarted),
                  );
      if (!savedAgent && savedConfiguration && knownRejection) {
        if (repositoryBindings.length) {
          requireRepositoryReload();
        } else {
          rejectedAgentAttempt = { kind: "ordinary" };
        }
        if (rejectedAgentAttempt?.kind === "repository-scoped") {
          recoveryMessage.textContent = `Repository-scoped Agent creation returned a known rejection. Configuration ${savedConfiguration.id} remains saved. Reload current repository choices to refresh policy before retrying, or start a new draft. Starting a new draft does not delete this Configuration.`;
          recovery.hidden = false;
        } else {
          recovery.hidden = true;
        }
      } else if (outcomeUnknown) {
        rejectedAgentAttempt = undefined;
        recovery.hidden = true;
      }
      // A plugin refusal's own fixes edit the Configuration or move the Agent, and this form can
      // no longer edit the Configuration it saved. Name the fix that works here (finding 1863).
      const refusedPlugin =
        !savedAgent && savedConfiguration && error.status === 400 && error.serverMessage
          ? Object.keys(body.plugins ?? {})
              .filter((id) => error.serverMessage?.includes(`plugin ${id}`))
              .sort((a, b) => b.length - a.length)[0]
          : undefined;
      const guidance =
        savedConfiguration && refusedPlugin
          ? ` This form cannot edit saved Configuration ${savedConfiguration.id}. Deselect plugin ${refusedPlugin} under Plugins and select Create Agent again; to use the plugin, fix the setting on the new Agent's Configuration tab, then select the plugin on its Plugins tab.`
          : "";
      // A member's grant of the new Agent's credential access is refused as Installation
      // administration: name who finishes it (UX plan A2), and offer no retry of it (finding 2109).
      const memberGrantRefused =
        Boolean(savedAgent) && capabilitiesUnreadable && error.status === 403;
      credentialGrantRefused ||= memberGrantRefused;
      refusedInConfiguration = !savedConfiguration && showChannelBindingRefusal(cause);
      feedback.textContent =
        refusedInConfiguration || confirmedSecretConflict
          ? ""
          : (memberGrantRefused ? MEMBER_GRANT_REFUSED : detail) +
            guidance +
            (error.requestId ? ` ${requestIdText(error.requestId)}` : "");
      if (!refusedInConfiguration && !confirmedSecretConflict && !savedAgent) {
        offerPresetVariableChange(
          typeof responseFields(cause).refusal === "string" ? undefined : error.serverMessage,
        );
      }
      focusFeedbackLine(confirmedSecretConflict ? secretConflictRecovery : feedback);
      // A create that raced another Agent to the name (the preflight checked it).
      if (!savedAgent && error.status === 409 && error.serverMessage === AGENT_NAME_CONFLICT) {
        markNameTaken();
      }
      keepDraftAfterRefusal();
    } finally {
      endCreate();
      if (context.isCurrent()) {
        pending = false;
        if (credentialGrantRefused) {
          showSavedStatus();
          renderChannelEditor();
        }
        updateControls();
        if (refusedInConfiguration) {
          focusConfiguration();
        }
      }
    }
  });
  view.replaceChildren(
    ...(notReadyNote ? [notReadyNote] : []),
    intro,
    accessStatus,
    tabs,
    form,
    channelsPanel,
    // Why Create waits, and its retry, show on every tab: they are not one tab's fields.
    capabilityStatus,
    retryCapabilityDiscovery,
    // The outcome leads; the saved-resources line identifies what was kept (finding 1862).
    feedback,
    savedStatus,
    recovery,
    actions,
  );
  observeCreateActions(actions);
  context.onResume?.(observeCreateActions);
  context.setDraftCapture(captureDraft, unsavedDraft);
  context.setDiscardOnExit(false);
  return { name, tabs, presetBadge, configuration };
}
