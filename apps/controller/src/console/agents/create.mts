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
  STARTUP_MODEL_DESTINATION_HINT,
  EMBEDDED_SOURCE_HINT,
  configuredHarnessId,
  addProviderCredential,
  credentialSourceOperateDenial,
  modelCredentialSourceSelection,
  modelCredentialPolicy,
  harnessAuthDescription,
  modelSourceProvider,
  type ModelDeliveryCapabilities,
} from "./harness-auth.mjs";
import {
  createCredentialSourcePicker,
  staticCredentialSourceSelection,
} from "../credential-source-picker.mjs";
import { providerSupportsCodex } from "../model-provider-options.mjs";
import { openModelProviderEditor, providerTemplates } from "../model-providers.mjs";
import { namedProviderChoices, providerModelTable } from "./named-provider-choices.mjs";
import { openStaticCredentialSourceDialog } from "../credential-source-dialog.mjs";
import { type DeviceLogin, createDeviceLogin, deviceLoginOffered } from "./device-login.mjs";
import {
  ACCESS_NOT_INCLUDED,
  agentCreateDenied,
  askAdministratorTo,
  CONFIGURATION_CREATE_REFUSED,
} from "./access-reasons.mjs";
import { createRepositoryFields, FIRST_REPOSITORY_DEPLOYMENT_WARNING } from "./repositories.mjs";
import { ensureCredentialOperateBinding } from "./credential-access.mjs";
import { createNetworkProxyFields, type NetworkProxyDraft } from "./network-proxy.mjs";
import {
  changeConfigurationBinding,
  createConfigurationCredentialBindings,
} from "./configuration-credentials.mjs";
import { workspaceFileProblem } from "./workspace.mjs";
import {
  configurationSchemaReader,
  editableConfigurationViews,
} from "./configuration-settings.mjs";
import { namespaceNameProblem } from "../namespaces.mjs";
import {
  createPresetFields,
  type PresetDraft,
  presetVariableLabels,
  type PresetReturn,
  refusedPresetVariables,
} from "./presets.mjs";
import { provisioningJob } from "./provisioning-job.mjs";
import { createPluginDiscovery, PLUGIN_CREDENTIAL_REQUIRED } from "./plugin-discovery.mjs";
import {
  pluginConnectionControl,
  retireChangedPluginConsent,
  retirePluginConsent,
  type SlotConnection,
} from "./plugin-connection.mjs";
import { createSlackApproverField } from "./slack-approvers.mjs";
import { CHANNEL_PROVIDERS, renderChannels } from "../channels.mjs";
import {
  channelCredentialBindingKeys,
  createChannelCredentialBindingFields,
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
  developmentOption,
  GENERIC_CONFLICT,
  link,
  message,
  NAMESPACE_MISSING,
  NAMESPACE_RECHECK_MS,
  namespaceCreation,
  namespacePath,
  neutralDeploymentOutcome,
  preAdmissionRefusal,
  rejectionMessage,
} from "./list.mjs";

type ApplyPreset = Parameters<typeof createPresetFields>[1];
type PresetOptions = Partial<Parameters<ApplyPreset>[1]>;
type Permissions = Static<typeof NamespaceCallerPermissionsResponse>["data"];
type CreateRequest = (
  path: string,
  options?: RequestOptions & { revalidate?: false; rereadOnResume?: true; readOnly?: true },
) => Promise<unknown>;
type Repositories = ReturnType<typeof createRepositoryFields>;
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

function configuredCatalog(values: Record<string, unknown> | undefined, provider: string) {
  const providers = objectFields(objectFields(values?.models).providers);
  return objectFields(providers[provider]).models;
}

function primaryAndFallbackRefs(defaultModel: unknown, entries: unknown) {
  const selections = [
    defaultModel,
    ...Object.values(objectFields(entries)).map((entry) => objectFields(entry).model),
  ];
  return new Set(
    selections.flatMap((selection) => [
      modelPrimary(selection),
      ...(isObject(selection) && isArray(selection.fallbacks) ? selection.fallbacks : []),
    ]),
  );
}

// A selectable catalog row has an explicit runtime policy. A routing hint or wildcard
// alone does not select another model. The native allow list is optional.
function configuredChoices(values: Record<string, unknown> | undefined) {
  const defaults = objectFields(objectFields(values?.agents).defaults);
  const ref = modelPrimary(configuredModelSelection(values));
  const selected = new Set<string>();
  if (!ref?.includes("/")) {
    return selected;
  }
  const provider = ref.slice(0, ref.indexOf("/"));
  selected.add(ref.slice(provider.length + 1));
  const policies = objectFields(defaults.models);
  const allow = objectFields(defaults.modelPolicy).allow;
  const catalog = configuredCatalog(values, provider);
  for (const row of isArray(catalog) ? catalog : []) {
    const id = objectFields(row).id;
    if (typeof id !== "string") {
      continue;
    }
    const key = `${provider}/${id}`;
    if (Object.hasOwn(policies, key) && (!isArray(allow) || allow.includes(key))) {
      selected.add(id);
    }
  }
  return selected;
}

export interface CreateAgentDraft {
  rendered: PresetLaunchSettings;
  presetOptions: PresetOptions;
  touched: boolean;
  nativeAdmin: boolean;
  inputs: Record<string, string>;
  edited: boolean;
  manualModel: boolean;
  multipleModels?: boolean;
  compatibleModelIds?: readonly string[];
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
  modelCredentialSource: CredentialSourceReference | null | undefined;
  repositoryAccess: ReturnType<Repositories["access"]>;
  scopedGrants?: ReturnType<Repositories["scopedGrants"]>;
  sharedGitAccess?: ReturnType<Repositories["sharedGitAccess"]>;
  directCredentialSources?: DirectCredentialSourceRowDraft[];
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
  status: HTMLElement;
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
    kind: "Configuration" | "CredentialSource" | "ServiceAccount",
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

function configurationTemplate(
  harnessId: string,
  nativeProvider: string,
  providerModel: string,
  choices: readonly string[] = [],
  providerId?: string,
  openAiBaseUrl?: string,
) {
  providerId =
    providerId ??
    (harnessId === "codex"
      ? "codex"
      : nativeProvider.startsWith("mpr_")
        ? "openai"
        : nativeProvider);
  const named = nativeProvider.startsWith("mpr_");
  const ids = [...new Set([providerModel, ...choices])];
  const references = ids.map((id) => `${providerId}/${id}`);
  let baseUrl =
    nativeProvider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1";
  let api = nativeProvider === "anthropic" ? "anthropic-messages" : "openai-responses";
  if (harnessId === "codex") {
    baseUrl = "http://127.0.0.1:9";
  } else if (nativeProvider === "openai" && openAiBaseUrl && openAiBaseUrl !== baseUrl) {
    baseUrl = openAiBaseUrl;
    api = "openai-completions";
  }
  const provider = {
    [providerId]: {
      // OCC resolves the saved provider's endpoint and model metadata when it creates a revision.
      ...(named
        ? {}
        : {
            baseUrl,
            api,
          }),
      models: ids.map((id) => ({
        id,
        name: id,
        ...(harnessId === "openclaw" && nativeProvider === "openai"
          ? {
              contextWindow: 128000,
              maxTokens: 8192,
              reasoning: true,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            }
          : {}),
      })),
    },
  };

  const { plugins, ...base } = structuredClone(defaultCodexPreset.template.configuration.values);
  return {
    ...base,
    ...(providerModel
      ? {
          agents: {
            defaults: {
              model: references[0]!,
              models: Object.fromEntries(
                references.map((ref) => [ref, { agentRuntime: { id: harnessId } }]),
              ),
              ...(references.length > 1 ? { modelPolicy: { allow: references } } : {}),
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
  status,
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
        status.textContent = "Agent created. Opening its first deployment…";
        return { agentId, revisionId, tab: "deployment" as const };
      }
      deploymentRefused = readable === false;
    }
    started ||= current.status === "running";
    // A refusal also clears detail from the earlier job read, which may predate an access change.
    setText(
      status,
      (deploymentRefused ? null : jobDeploymentWait(current)) ??
        provisioningStatusText(started ? "running" : current.status),
    );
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
  // A failed job's reason leads the form's error line, so its status line would only repeat
  // that it failed (finding 2423).
  status.textContent =
    neutralOutcome === "stopped"
      ? "Provisioning stopped."
      : current?.status === "failed"
        ? ""
        : provisioningStatusText(current?.status);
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
    tab: "configuration" as const,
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
  status,
  namespaceId,
  attempt,
  retryUrl,
  isCurrent,
}: ProvisioningContext & { attempt: ProvisioningAttempt; retryUrl?: string | undefined }) {
  status.textContent = "Submitting provisioning request…";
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
  status.textContent = "Provisioning request accepted.";
  return waitForProvisioning({
    request,
    status,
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
  renderAgentForm(context, {}, {}, {}, returning);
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

// Deploy admission gives the Agent access to Credential Sources the member may operate.
const MEMBER_CREDENTIAL_ACCESS =
  "Deploying the new Agent gives it access to the Credential Sources it uses.";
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
// What Create Agent knows of its Namespace: missing from a list the form read (kept for Start
// over, which renders from the same context), otherwise its status.
function createNamespaceState(context: CreateAgentContext) {
  return context.namespaceMissing ? NAMESPACE_MISSING : namespaceCreation(context.namespace);
}

// A Namespace that is not ready keeps its note on the start page and the form, so the first
// sign is never a refused credential save or submit (findings 1895, 1990).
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
  returning?: PresetReturn,
) {
  const { view, request, namespaceId } = context;
  let proxyFieldsForControls: ReturnType<typeof createNetworkProxyFields> | null = null;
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
  const authHint =
    (method === "api_key" || method === "codex_pat") && Object.keys(auth).length === 1
      ? method
      : undefined;
  let binding: HarnessAuthBinding | undefined;
  if (method === "runtime" && Object.keys(auth).length === 1) {
    binding = { method };
  } else if (
    method === "credential_source" &&
    typeof auth.sourceId === "string" &&
    auth.sourceId &&
    Object.keys(auth).every((key) => key === "method" || key === "sourceId")
  ) {
    binding = { method, sourceId: auth.sourceId };
  } else if (method === "codex_pat" && !authHint) {
    const source = responseFields(auth.source);
    if (
      source.kind === "service_account" &&
      source.namespaceId === namespaceId &&
      typeof source.id === "string" &&
      source.id &&
      Object.keys(auth).every((key) => key === "method" || key === "source")
    ) {
      binding = { method, source: { kind: "service_account", namespaceId, id: source.id } };
    } else {
      throw new Error("Rendered Preset contains invalid service account authentication.");
    }
  } else if (!authHint && agent.harnessAuth != null) {
    throw new Error("Rendered Preset contains invalid Harness authentication.");
  }
  const presetModelSource =
    binding?.method === "credential_source"
      ? { kind: "credential_source" as const, namespaceId, id: binding.sourceId }
      : undefined;
  const boundSource =
    presetModelSource ?? (binding?.method === "codex_pat" ? binding.source : undefined);
  const hasBoundModelCredential = boundSource !== undefined;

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
  const openclawOption = element("option", { value: "openclaw" }, "OpenClaw");
  const harness = element(
    "select",
    { id: "agent-harness", "aria-describedby": "agent-harness-hint" },
    codexOption,
    openclawOption,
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
    element(
      "optgroup",
      { label: "Built-in providers" },
      element("option", { value: "openai" }, "OpenAI"),
      element("option", { value: "anthropic" }, "Anthropic"),
    ),
  );
  nativeProvider.value = initialModel?.startsWith("anthropic/") ? "anthropic" : "openai";
  const providers = namedProviderChoices(
    context,
    nativeProvider,
    draft.inputs?.nativeProvider,
    refreshProviderModels,
  );
  function offeredModels() {
    return providers.manual
      ? [...configuredChoices(parseObject(configuration))].map((id) => ({ id, name: id }))
      : providers.offered();
  }
  let loadingProviderTemplates = false;
  const providerActionStatus = element("p", { className: "hint", role: "status" });
  const addProvider = button("Add model provider", () => void addModelProvider(), { size: "sm" });
  const providerActions = element("div", { hidden: true }, addProvider, providerActionStatus);
  const providerFamily = () => (providers.named() ? "openai" : nativeProvider.value);
  function modelOptions(provider = nativeProvider.value) {
    const prompt = element("option", { value: "" }, "Choose a model");
    if (provider.startsWith("mpr_")) {
      return [
        prompt,
        ...offeredModels().map(({ id, name }) =>
          element("option", { value: id }, name && name !== id ? `${name} · ${id}` : id),
        ),
      ];
    }
    const choices =
      provider === "openai" && compatibleModelIds.length > 0
        ? compatibleModelIds
        : provider === "anthropic"
          ? MODEL_CHOICES.anthropic
          : MODEL_CHOICES.openai;
    return [prompt, ...choices.map((id) => element("option", { value: id }, id))];
  }
  const providerReference = () =>
    providers.named() ? { modelProviderId: nativeProvider.value } : {};
  const useModelChoices = !binding && typeof initialModel !== "string";
  const model = element("input", {
    id: useModelChoices ? "agent-model-manual" : "agent-model",
    required: !useModelChoices,
    autocomplete: "off",
    pattern: "\\S+",
  });
  model.value = initialModel?.split("/").slice(1).join("/") || "";
  const apiKeyOption = element("option", { value: "api_key" }, "OpenAI API key");
  const patOption = element("option", { value: "codex_pat" }, "Service Accounts");
  const oauthOption = element("option", { value: "device_login" }, "ChatGPT OAuth (Experimental)");
  const authMethod = element(
    "select",
    { id: "agent-auth-method" },
    apiKeyOption,
    patOption,
    oauthOption,
  );
  authMethod.value = authHint ?? (binding?.method === "codex_pat" ? "codex_pat" : "api_key");
  const usesCodexLogin = () =>
    (binding?.method ?? authMethod.value) === "codex_pat" ||
    (!binding && authMethod.value === "device_login");
  let modelCredentialSource = draft.modelCredentialSource;
  const authMethodField = field("Authentication method", authMethod);
  let manualModel = !useModelChoices;
  let compatibleModelIds = [...(draft.compatibleModelIds ?? [])];
  let modelListGeneration = 0;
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
    { id: useModelChoices ? "agent-model" : "agent-provider-model" },
    ...modelOptions(),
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
  const modelBaseUrl = element("input", {
    id: "agent-model-base-url",
    type: "url",
    value: "https://api.openai.com/v1",
    autocomplete: "off",
    spellcheck: "false",
  });
  const modelListKey = element("input", {
    id: "agent-model-list-key",
    type: "password",
    autocomplete: "off",
  });
  const modelListStatus = element("p", {
    id: "agent-model-list-status",
    className: "hint",
    role: "status",
  });
  const loadModels = button("Load models", () => void loadCompatibleModels(), { size: "sm" });
  const compatibleModelDiscovery = element(
    "div",
    { id: "compatible-model-discovery" },
    field(
      "Model base URL",
      modelBaseUrl,
      "HTTPS URL for the OpenAI provider. Use the endpoint's base URL, usually ending in /v1, to list its models.",
    ),
    field(
      "API key to list models",
      modelListKey,
      "Sent only to list models. It is cleared after the request and is not the saved Credential Source.",
    ),
    loadModels,
    modelListStatus,
  );
  const modelField = field("Model ID", model, "Enter a model ID available to this credential.");
  const choiceField = field(
    "Model",
    modelChoice,
    "Choose a model your credential can access, or enter another model ID manually.",
  );
  let multipleModels = draft.multipleModels ?? false;
  const checklist = providerModelTable(changeModel);
  const toggleMultiple = button("Choose multiple models", () => {
    const values = readModelConfiguration();
    if (typeof values === "string") {
      focusConfiguration();
      return;
    }
    if (multipleModels && configuredChoices(values).size > 1) {
      if (!applyModelChoices(values, model.value, [model.value])) {
        return;
      }
    }
    multipleModels = !multipleModels;
    if (!multipleModels && !manualModel) {
      modelChoice.value = model.value;
      manualModel = modelChoice.value !== model.value;
    }
    updateControls();
    if (multipleModels) {
      checklist.fields.querySelector("input")?.focus();
    } else {
      (manualModel ? model : modelChoice).focus();
    }
  });
  const modelSection = element(
    "section",
    { className: "model-selection" },
    compatibleModelDiscovery,
    ...(!binding ? [choiceField, toggleModel] : []),
    modelField,
    providers.notice,
    checklist.fields,
    ...(!binding ? [toggleMultiple] : []),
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
    const choices = modelOptions();
    const available = new Set(choices.map((entry) => entry.value));
    const nextModel = available.has(selectedModel) ? selectedModel : "";
    if (values === "invalid-allow" || !canMergeModelCatalog(values, nextModel, resetTransport)) {
      return false;
    }
    manualModel = !useModelChoices && !providers.named();
    setModelFieldValue(model, nextModel);
    modelChoice.replaceChildren(...choices);
    modelChoice.value = model.value;
    updateModelConfiguration(resetTransport, values);
    updateControls();
    return true;
  }
  if (!binding) {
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
  const enrollmentKey = "credential-source-create-agent-model-credential";
  const modelSourceStatus = element("p", { className: "hint", role: "status" });
  const selectedDraftSource =
    draft.inputs?.modelCredentialChoice !== "new" &&
    modelCredentialSource?.kind === "credential_source"
      ? modelCredentialSource
      : null;
  const modelSourcePicker = createCredentialSourcePicker(context, {
    ...modelCredentialSourceSelection,
    id: "agent-model-credential",
    label: "Model credential",
    addNew: {
      label: "Add new credential…",
      initial:
        draft.inputs?.authMethod === "device_login" && draft.inputs.modelCredentialChoice === "new",
      onCreate(): void | false {
        if (authMethod.value === "device_login") {
          return false;
        }
        if (!presets.refuseUnused()) {
          openModelCredentialDialog();
        }
      },
    },
    initial: selectedDraftSource,
    ...(selectedDraftSource ? { currentId: selectedDraftSource.id } : {}),
    onChange(source) {
      edited = true;
      modelSourceStatus.textContent = "";
      modelCredentialSource = source;
      resetPluginDiscovery();
      feedback.textContent = "";
      refreshProviderModels();
    },
  });
  const modelSourceHint = element("p", { className: "hint", hidden: true });
  const oauthLogin = createDeviceLogin({
    context,
    initial: draft.oauthLogin,
    hint: "Sign in for this dedicated Codex Agent. The same saved login supports plugin browsing before deployment and when editing later versions.",
    onChange(source) {
      if (authMethod.value === "device_login" && modelSourcePicker.creating) {
        modelCredentialSource = source;
        resetPluginDiscovery();
        updateControls();
      }
    },
  });
  const authSection = element(
    "fieldset",
    { className: "harness-auth-fields" },
    element("legend", {}, "Model provider"),
    field("Provider", nativeProvider),
    providerActions,
    field("Harness", harness),
    providers.status,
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
    ...(!binding ? [modelSourceStatus, oauthLogin.section] : []),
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
  async function loadCompatibleModels() {
    const baseUrl = modelBaseUrl.value.trim();
    const apiKey = modelListKey.value;
    modelListStatus.textContent = "";
    if (
      harness.value !== "openclaw" ||
      nativeProvider.value !== "openai" ||
      providers.named() ||
      usesCodexLogin()
    ) {
      return;
    }
    if (!baseUrl || !apiKey.trim()) {
      modelListStatus.textContent = "Enter the base URL and an API key, then load models.";
      return;
    }
    const generation = ++modelListGeneration;
    const requestedProvider = nativeProvider.value;
    const requestedHarness = harness.value;
    loadModels.disabled = true;
    modelListStatus.textContent = "Loading models…";
    const currentRequest = () =>
      generation === modelListGeneration &&
      context.isCurrent() &&
      nativeProvider.value === requestedProvider &&
      harness.value === requestedHarness &&
      modelBaseUrl.value.trim() === baseUrl;
    try {
      const models = (await context.request(namespacePath(context.namespaceId) + "/agents/models", {
        method: "POST",
        readOnly: true,
        body: { provider: "openai", authMethod: "api_key", apiKey, baseUrl },
      })) as { id: string; name?: string }[];
      if (!currentRequest()) {
        return;
      }
      compatibleModelIds = models.map((item) => item.id).filter((id) => id.length > 0);
      modelListStatus.textContent =
        compatibleModelIds.length > 0
          ? `Loaded ${compatibleModelIds.length} models.`
          : "That endpoint returned no models. Check the base URL and key.";
      manualModel = false;
      modelChoice.replaceChildren(...modelOptions());
      if (compatibleModelIds.length === 1) {
        modelChoice.value = compatibleModelIds[0]!;
        model.value = compatibleModelIds[0]!;
        updateModelConfiguration();
      }
    } catch (cause) {
      if (!currentRequest()) {
        return;
      }
      const failure = requestFailure(cause);
      if (failure.status === 401) {
        context.onExpired();
        return;
      }
      modelListStatus.textContent =
        failure.serverMessage || "Could not load models. Check the base URL and key.";
    } finally {
      if (generation === modelListGeneration) {
        modelListKey.value = "";
        if (context.isCurrent()) {
          updateControls();
        }
      }
    }
  }
  const openAiListBaseUrl = () => {
    if (
      harness.value !== "openclaw" ||
      nativeProvider.value !== "openai" ||
      providers.named() ||
      usesCodexLogin()
    ) {
      return undefined;
    }
    const value = modelBaseUrl.value.trim();
    return value && value !== "https://api.openai.com/v1" ? value : undefined;
  };
  const currentTemplate = () =>
    JSON.stringify(
      configurationTemplate(
        harness.value,
        nativeProvider.value,
        model.value.trim(),
        [
          ...(multipleModels || providers.named()
            ? configuredChoices(parseObject(configuration))
            : []),
        ],
        undefined,
        openAiListBaseUrl(),
      ),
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
    configurationViews.sync();
    renderChannelEditor();
  });
  function pluginIdsValid(ids: unknown) {
    return ids === undefined || (isArray(ids) && ids.every((id) => typeof id === "string"));
  }
  // Codex controls require a valid allowlist when supplied; other Harness drafts stay editable.
  function validModelPluginAllow(values: Record<string, unknown>, targetHarness = harness.value) {
    return targetHarness !== "codex" || pluginIdsValid(objectFields(values.plugins).allow);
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
    if (validModelPluginAllow(values, targetHarness)) {
      return values;
    }
    configurationError.show("Set plugins.allow to an array of strings, or remove the field.");
    focusConfiguration();
    return "invalid-allow";
  }
  function modelProviderKey(
    values: ReturnType<typeof readModelConfiguration>,
    resetTransport = false,
  ) {
    if (harness.value !== "codex") {
      return providerFamily();
    }
    // An authored Codex configuration can use the openai/ prefix.
    const ref =
      typeof values === "string" ? undefined : modelPrimary(configuredModelSelection(values));
    return !resetTransport && ref?.startsWith("openai/") && configuredHarnessId(values) === "codex"
      ? "openai"
      : "codex";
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
    const providerId = modelProviderKey(values);
    const catalog = configuredCatalog(values, providerId);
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
  function changeModel(id: string, include: boolean, makeDefault: boolean) {
    const values = readModelConfiguration();
    if (typeof values === "string") {
      focusConfiguration();
      return;
    }
    const choices = configuredChoices(values);
    if (include) {
      choices.add(id);
    } else {
      choices.delete(id);
    }
    let primary = model.value;
    if (!primary || makeDefault) {
      primary = id;
    } else if (!include && id === primary) {
      primary = "";
    }
    if (!applyModelChoices(values, primary, [...choices])) {
      updateControls();
    }
  }

  function applyModelChoices(values: Record<string, unknown>, primary: string, choices: string[]) {
    const defaults = objectFields(objectFields(values.agents).defaults);
    const allow = objectFields(defaults.modelPolicy).allow;
    if (
      (defaults.models !== undefined && !isObject(defaults.models)) ||
      (defaults.modelPolicy !== undefined && !isObject(defaults.modelPolicy)) ||
      (allow !== undefined && !(isArray(allow) && allow.every((ref) => typeof ref === "string")))
    ) {
      configurationError.show("Fix the model policy in Configuration JSON before changing models.");
      focusConfiguration();
      return false;
    }
    if (!canMergeModelCatalog(values, primary)) {
      return false;
    }
    setModelFieldValue(model, primary);
    updateModelConfiguration(false, values, choices);
    return true;
  }

  function updateModelConfiguration(
    resetTransport = false,
    values = readModelConfiguration(),
    choices?: readonly string[],
  ) {
    if (typeof values === "string" || !canMergeModelCatalog(values, model.value, resetTransport)) {
      return;
    }
    retainPendingModel(values);
    const providerId = modelProviderKey(values, resetTransport);
    if (multipleModels && choices === undefined) {
      choices = model.value ? [...configuredChoices(values)] : [];
    }
    const next = configurationTemplate(
      harness.value,
      nativeProvider.value,
      model.value.trim(),
      choices,
      providerId,
      openAiListBaseUrl(),
    );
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
    const referencedModels = primaryAndFallbackRefs(nextModel, nextEntries);
    // Keep selected alternatives independently of automatic fallback settings. A
    // provider change drops the old selections along with the old transport.
    const removed = new Set<string>();
    if (choices || resetTransport) {
      const previousProvider = previousModel?.split("/")[0];
      const previousRefs = new Set(
        [...configuredChoices(values)].map((id) => `${previousProvider}/${id}`),
      );
      const policies = next.agents?.defaults.models ?? {};
      for (const [ref, policy] of Object.entries(policies)) {
        referencedModels.add(ref);
        modelSettings[ref] = { ...objectFields(modelSettings[ref]), ...policy };
      }
      for (const ref of previousRefs) {
        if (!referencedModels.has(ref)) {
          delete modelSettings[ref];
          removed.add(ref);
        }
      }
      const policy = objectFields(defaults.modelPolicy);
      const allow = isArray(policy.allow) ? policy.allow : [];
      const other = allow.filter((ref) => typeof ref !== "string" || !previousRefs.has(ref));
      // A deselected fallback keeps its catalog row for automatic retries. With no
      // explicit allow list, that row would immediately become selectable again.
      const retainedFallback = [...referencedModels].some(
        (ref) =>
          typeof ref === "string" &&
          Object.hasOwn(modelSettings, ref) &&
          !Object.hasOwn(policies, ref),
      );
      if (
        choices &&
        (choices.length > 1 || other.length || allow.length === 1 || retainedFallback)
      ) {
        defaults.modelPolicy = {
          ...policy,
          allow: [...new Set([...Object.keys(policies), ...other])],
        };
      } else if (other.length !== allow.length) {
        if (other.length) {
          policy.allow = other;
        } else {
          delete policy.allow;
          if (!Object.keys(policy).length) {
            delete defaults.modelPolicy;
          }
        }
      }
    }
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
    const templateProvider = next.models?.providers[providerId];
    const templateTransport =
      templateProvider?.baseUrl === undefined
        ? {}
        : { baseUrl: templateProvider.baseUrl, api: templateProvider.api };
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
    } else if (choices) {
      // Keep operator-authored metadata, including rows still used for fallback.
      const block = objectFields(providers[providerId] ?? next.models?.providers[providerId]);
      const catalog = isArray(block.models) ? block.models : [];
      const retained = catalog.filter(
        (row) =>
          !removed.has(`${providerId}/${objectFields(row).id}`) &&
          !removed.has(String(objectFields(row).id)),
      );
      const ids = new Set(retained.map((row) => objectFields(row).id));
      for (const row of next.models?.providers[providerId]?.models ?? []) {
        if (!ids.has(row.id) && !ids.has(`${providerId}/${row.id}`)) {
          retained.push(row);
        }
      }
      providers[providerId] = { ...block, ...templateTransport, models: retained };
    } else if (selectedModel) {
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
          ...templateTransport,
          models:
            previousEntry && !retainPrevious
              ? existingModels.map((entry) => (entry === previousEntry ? selectedEntry : entry))
              : [...existingModels, selectedEntry],
        };
      } else {
        providers[providerId] = {
          ...(provider ?? {}),
          ...templateTransport,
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
  function refreshProviderModels() {
    // After a rejected Agent save the credential can change, but the saved
    // Configuration's model choices cannot. Retry must display those same IDs.
    if (savedConfiguration) {
      providers.showSaved(configuredChoices(parseObject(configuration)));
      updateControls();
      return;
    }
    void providers.discover(modelCredentialSource?.id, () => {
      if (!providers.blocked && !providers.manual && !applyDiscoveredModels()) {
        providers.retryAfterEdit();
      }
      updateControls();
    });
    updateControls();
  }

  function applyDiscoveredContextWindows(values: Record<string, unknown>) {
    const provider = modelProviderKey(values);
    const catalog = configuredCatalog(values, provider);
    if (!isArray(catalog)) {
      return;
    }
    const agents = objectFields(values.agents);
    const refs = primaryAndFallbackRefs(objectFields(agents.defaults).model, agents.entries);
    const windows = new Map(
      providers.offered().map(({ id, contextWindow }) => [id, contextWindow]),
    );
    for (const row of catalog) {
      if (!isObject(row) || typeof row.id !== "string" || row.contextWindow !== undefined) {
        continue;
      }
      // Only a primary or fallback can use its full reference. Other prefixes belong to the ID.
      const id = refs.has(row.id) ? row.id.slice(provider.length + 1) : row.id;
      const limit = windows.get(id);
      if (limit !== undefined) {
        row.contextWindow = limit;
      }
    }
  }

  function applyDiscoveredModels() {
    const values = readModelConfiguration();
    if (typeof values === "string") {
      return false;
    }
    // Keep explicit choices still offered by the new key. Use the provider
    // default only if it is available and no checked model remains.
    const available = new Set(providers.offered().map(({ id }) => id));
    const previous = configuredChoices(values);
    const retained = [...previous].filter((id) => available.has(id));
    const preferred = providers.selected()?.defaultModelId;
    if (!retained.length && preferred && available.has(preferred)) {
      retained.push(preferred);
    }
    const primary = retained[0] ?? "";
    if (primary === model.value && retained.length === previous.size) {
      return true;
    }
    return applyModelChoices(values, primary, retained);
  }

  function clearModelCredential() {
    providers.clear();
    modelSourceStatus.textContent = "";
    modelCredentialSource = null;
    modelSourcePicker.reset();
  }
  modelBaseUrl.addEventListener("change", () => {
    modelListGeneration += 1;
    compatibleModelIds = [];
    modelListStatus.textContent = "";
    modelChoice.replaceChildren(...modelOptions());
    updateModelConfiguration();
    updateControls();
  });
  nativeProvider.addEventListener("change", () => {
    providerActionStatus.textContent = "";
    // Operator-managed Presets retain the embedded harness required by their fixed binding.
    const provider = providers.selected();
    const targetHarness =
      nativeProvider.value === "anthropic" ||
      binding?.method === "runtime" ||
      (provider && !providerSupportsCodex(provider))
        ? "openclaw"
        : "codex";
    const values = readModelConfiguration(targetHarness);
    if (values === "invalid-allow") {
      // The native select changed before preflight; retain the last applied provider.
      nativeProvider.value = appliedProvider;
      return;
    }
    appliedProvider = nativeProvider.value;
    modelListGeneration += 1;
    multipleModels = false;
    harness.value = targetHarness;
    mode.value = harness.value === "codex" || provider ? "dedicated" : "embedded";
    // A provider change must not send the previous provider's key to a different service.
    clearModelCredential();
    compatibleModelIds = [];
    modelListKey.value = "";
    modelListStatus.textContent = "";
    if (!binding) {
      authMethod.value = "api_key";
      resetModelChoices(true, provider?.defaultModelId, values);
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
    modelListGeneration += 1;
    mode.value =
      harness.value === "codex" || providers.named() ? "dedicated" : defaultOpenClawMode();
    modeDefaulted = true;
    if (providers.named()) {
      // Both Harnesses use the same catalog. A lookup in flight has no rows yet,
      // so keep the explicit choices until the selected key's results arrive.
      if (typeof values !== "string") {
        updateModelConfiguration(true, values, [...configuredChoices(values)]);
      }
      updateControls();
      return;
    }
    // Service account tokens cannot authenticate OpenClaw; require a new API key.
    if (
      !binding &&
      harness.value === "openclaw" &&
      ["codex_pat", "device_login"].includes(authMethod.value)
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
    if (providers.named()) {
      const id = ref?.slice(ref.indexOf("/") + 1) ?? "";
      modelChoice.replaceChildren(...modelOptions());
      modelChoice.value = id;
      setModelFieldValue(model, modelChoice.value);
    } else if (typeof ref === "string" && /^(openai|anthropic|codex)\//.test(ref)) {
      if (!hasBoundModelCredential) {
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
    } else if (values && !ref && !pendingModelSelections && validModelPluginAllow(values)) {
      setModelFieldValue(model, "");
      modelChoice.value = "";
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
  let pluginSlots: readonly AgentPluginCredentialSlot[] = [];
  let pluginConnectionNotice:
    { pluginId: string; slotId: string; message: string; retry?: boolean } | undefined;
  let pluginHarness = harness.value;
  let installationCapabilities: ModelDeliveryCapabilities | undefined;
  const pluginCatalog = element(
    "select",
    { id: "agent-plugin-catalog" },
    element("option", { value: "combined" }, "Bundled and imported plugins"),
    element("option", { value: "default" }, "Hosted plugins"),
  );
  const catalogControl = field(
    "Plugin catalog",
    pluginCatalog,
    "Remove all selections to switch catalogs.",
  );
  const pluginCatalogs = () =>
    installationCapabilities?.pluginCatalogs?.filter(
      (candidate) => candidate.harnessId === harness.value,
    ) ?? [];
  function currentPluginCatalog() {
    const catalogs = pluginCatalogs();
    return (
      catalogs.find((item) => item.pluginDiscovery?.catalog === pluginCatalog.value) ?? catalogs[0]
    );
  }
  function updateCatalogControl() {
    const catalogs = pluginCatalogs().filter((item) => item.pluginDiscovery);
    catalogControl.hidden = catalogs.length < 2;
    const values = parseObject(plugins);
    const [pluginId] = Object.keys(values ?? {});
    pluginCatalog.disabled = !values || pluginId !== undefined;
    if (pluginId && !catalogControl.hidden) {
      // Selections share one Driver. The Installation lists the default for native IDs first.
      const owner =
        catalogs.find((item) => pluginId.startsWith(`${item.pluginPolicies.driver.id}:`)) ??
        catalogs[0];
      pluginCatalog.value = owner?.pluginDiscovery?.catalog ?? pluginCatalog.value;
    }
  }
  function changePluginCatalog() {
    pluginSlots = [];
    applyPluginCapabilities();
    pluginDiscovery.reset();
  }
  pluginCatalog.addEventListener("change", changePluginCatalog);
  plugins.addEventListener("input", () => {
    const previous = pluginCatalog.value;
    updateCatalogControl();
    if (pluginCatalog.value !== previous) {
      changePluginCatalog();
    }
  });
  function discoveryCredential() {
    const discovery = currentPluginCatalog()?.pluginDiscovery;
    if (!discovery) {
      return null;
    }
    if (discovery.credential === "none") {
      return mode.value === "dedicated" ? {} : null;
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
    clearPendingFeedback() {
      if (pluginConnectionNotice?.retry) {
        pluginConnectionNotice = undefined;
      }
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
    catalogControl,
    canDiscover: () => Boolean(discoveryCredential()),
    isPending: () => pending,
    requestBody: (body) => ({
      ...discoveryCredential(),
      ...(!("pluginId" in body) &&
        !catalogControl.hidden &&
        pluginCatalog.value === "combined" && { catalog: "combined" }),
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
      applyPluginCapabilities();
    },
    onAccountSelectionChange(slot) {
      if (slot && draftConnection.feedback?.(slot)) {
        pluginConnectionNotice = undefined;
      }
      retireChangedPluginConsent(draftConnection);
    },
    renderAccountConnection: (slot, stage, canStage) =>
      pluginConnectionControl(context, slot, draftConnection, stage, canStage),
    unavailableMessage: () => {
      const discovery = currentPluginCatalog()?.pluginDiscovery;
      if (!discovery) {
        return "This Installation has no plugin catalog for the selected Harness.";
      }
      return discovery.credential === "none"
        ? "Choose Dedicated mode to browse this catalog."
        : PLUGIN_CREDENTIAL_REQUIRED;
    },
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
    updateCatalogControl();
    const catalog = currentPluginCatalog();
    const policies = catalog?.pluginPolicies;
    pluginFields.setCapabilities(
      policies
        ? { ...policies, catalog: catalog.pluginDiscovery?.catalog, credentialSlots: pluginSlots }
        : null,
    );
    defaultApprovers.hidden = policies?.approvers?.agent !== true;
    directoryApproversAvailable = !defaultApprovers.hidden;
    directorySourcePicker.setActive(directoryApproversAvailable && !directorySetup.hidden);
    if (!defaultApprovers.hidden) {
      defaultApprovers.refreshNames();
    } else if (installationCapabilities && pluginApprovers !== undefined) {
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
  let namespaceCapabilityFailure: string | undefined;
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
  // Create can resend an admitted plan after the retry endpoint refuses a finished job.
  let admittedAttempt: ProvisioningAttempt | undefined;
  const capabilityStatus = element(
    "p",
    { id: "create-agent-capability-status", className: "hint", role: "status" },
    "Checking installation capabilities…",
  );
  // Above the form, not mid-form: why a member's form offers what it does (UX plan A2).
  // Granting an Agent credential access is Installation administration, so the member learns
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
  let modelEnrollmentPending = false;
  let channelEnrollmentPending = false;
  let createPending = false;
  let outcomeUnknown = false;
  let repositoryRetry: "reload-required" | "reloading" | "current" | undefined;
  let savedConfiguration = draft.savedConfiguration;
  let savedAgent: SavedAgent | undefined;
  const feedback = element("p", { className: "error", role: "alert" });
  const savedStatus = element("p", { className: "hint", role: "status" });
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
    void submitProvisioningAttempt(provisioningAttempt, provisioningAttempt.statusUrl);
  });
  const retryCapabilityDiscovery = button("Retry capability check", () => {
    if (namespaceCapabilityFailure) {
      void loadNamespaceCapabilities();
    } else {
      void loadInstallationCapabilities();
    }
  });
  const recoveryMessage = element("p", { id: "create-recovery-message", className: "muted" });
  const requiresRepositories = () => repositoryRetry !== undefined;
  const repositoryRetryLocked = () => requiresRepositories() && repositoryRetry !== "current";
  function setRepositoryRetry(next: typeof repositoryRetry) {
    // A second rejection or reload supersedes the earlier reload confirmation.
    if (repositoryRetry === "current") {
      showSavedStatus();
    }
    repositoryRetry = next;
  }
  function repositoryRecoveryHint(configurationId: string) {
    if (repositoryRetry === "reloading") {
      return "Reloading repository choices…";
    }
    if (repositoryRetry === "reload-required") {
      return `Repository-scoped Agent creation returned a known rejection. Configuration ${configurationId} remains saved. Reload repository choices to retry, or start a new draft.`;
    }
    if (repositories.missingRequiredSelection()) {
      return "Choose at least one approved repository on the Repositories tab to retry. To continue without repository grants, select Start a new draft.";
    }
    return repositories.scoped()
      ? "Review the selected GitHub repositories against the current limits before retrying."
      : "Check the access level for each selected repository before retrying.";
  }
  const reloadRepositories = button("Reload repository choices", async () => {
    if (!requiresRepositories() || !savedConfiguration) {
      return;
    }
    pending = true;
    setRepositoryRetry("reloading");
    updateControls();
    feedback.textContent = "";
    try {
      const outcome = await repositories.reload();
      switch (outcome.kind) {
        case "obsolete":
        case "expired":
          return;
        case "success":
          repositoryRetry = "current";
          savedStatus.textContent = `Repository choices reloaded. Retrying uses the saved Configuration ${savedConfiguration.id}.`;
          return;
        case "denied":
          repositoryRetry = "reload-required";
          feedback.textContent = `Repository choices could not be reloaded because Agent creation is denied. Configuration ${savedConfiguration.id} remains saved. Retry the reload or start a new draft.`;
          return;
        case "conflict":
          repositoryRetry = "reload-required";
          feedback.textContent = `Repository choices could not be reloaded because this Namespace no longer accepts new Agents. Configuration ${savedConfiguration.id} remains saved. Start a new draft only after the Namespace can accept Agents again.`;
          return;
        case "unavailable":
          repositoryRetry = "reload-required";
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
    // Cancel is the explicit discard; other exits keep the draft (finding 1902).
    button("Cancel", () => {
      const configurationToKeep = savedAgent ? undefined : savedConfiguration;
      const confirmation = [
        "Discard this draft?",
        configurationToKeep
          ? `Configuration ${configurationToKeep.id} will remain saved. A new draft can save another Configuration.`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
      if ((!configurationToKeep && !discardsWork()) || window.confirm(confirmation)) {
        context.setDiscardOnExit(true);
        context.navigate("agents");
      }
    }),
    startOver,
    retryProvisioning,
    submit,
  );
  const development = developmentOption();
  const developmentField = element(
    "div",
    { className: "field" },
    development.label,
    development.help,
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
    const next = renderAgentForm(context, settings, options, replacement);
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
  const presets = createPresetFields(context, replaceForm, returning, {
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
        sharedGitAccess: draft.sharedGitAccess,
        ...(draft.repositoryAccess ? { repositoryAccess: draft.repositoryAccess } : {}),
      },
      // New-Agent repository choices authorize Agent create: read them once an answer allows it,
      // never to learn the answer (finding 2909).
      { held: namespacePermissions?.agents?.create !== true, requiresRepositories },
    )).section,
  );
  const pluginsPanel = element("div", {}, pluginFields.section);
  const gatewayCredentialBindings = createConfigurationCredentialBindings(context, {
    bindings: () => configurationSecretBindings,
    excludedKeys: () => channelCredentialBindingKeys(parseObject(configuration)),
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
    writing: () =>
      modelEnrollmentPending ||
      channelEnrollmentPending ||
      networkProxyFields.enrollmentPending ||
      gatewayCredentialBindings.pending(),
    // The open credential editor already reports that creation is in progress.
    held: () => undefined,
  });
  const configurationField = field(
    "Configuration JSON",
    configuration,
    "Provider and model selections update this JSON. Supported Dedicated runtimes provision and deploy from this form unless you set GitHub access per repository. Embedded and unsupported runtimes save a draft for later deployment. Slack token Credential Sources can be selected in the channel editor.",
    configurationError.node,
  );
  // The Agent page's Settings | JSON views, over this form's JSON. The tab names the document, so
  // the header row has no heading.
  const configurationViews = editableConfigurationViews({
    editor: configuration,
    json: configurationField,
    schema: configurationSchemaReader(() =>
      request(`${namespacePath(namespaceId)}/agents/configuration-schema`, {
        revalidate: false,
        rereadOnResume: true,
      }),
    ),
    heading: false,
    isCurrent: () => context.isCurrent(),
    onUnreadable: () =>
      configurationError.show("Correct the Configuration JSON before you switch to Settings."),
  });
  const inSettingsView = (node: Node) =>
    configurationViews.head.contains(node) || configurationViews.settings.contains(node);
  // What reveals the JSON, an error under it for one, also shows the JSON view.
  configurationField.addEventListener(REVEAL_FIELD, () => configurationViews.show("json"));
  const configurationPanel = element(
    "div",
    {},
    configurationViews.head,
    configurationField,
    configurationViews.settings,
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
      if (!presetBadge || panel.contains(presetBadge)) {
        return;
      }
      // On Basics the chooser can show a different, unapplied Preset. Keep the origin
      // beside the fields it filled. Channels lives outside the form.
      if (panel === basicsPanel) {
        presetSection.after(presetBadge);
      } else if (panel === configurationPanel) {
        // In the Settings | JSON row, so the editor stays still when a Preset arrives.
        configurationViews.head.prepend(presetBadge);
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
  // Nor do they include a control of the Settings view: its search and Section select change
  // nothing, and a setting it changes reaches the form as an input event of the JSON.
  const outsideFormDraft = (target: EventTarget | null) =>
    target instanceof Node && (presetSection.contains(target) || inSettingsView(target));
  form.addEventListener("input", (event) => {
    if (outsideFormDraft(event.target)) {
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
    if (event.target === name) {
      checkName();
      if (nameTakenMarked) {
        nameTakenMarked = false;
        setFieldError(name, "");
      }
    }
  });
  form.addEventListener("change", (event) => {
    if (!outsideFormDraft(event.target)) {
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
    modelBaseUrl,
    configuration,
    plugins,
    pluginCatalog,
    ...Object.fromEntries(workspaceInputs),
  };
  if (draft.inputs && useModelChoices) {
    modelChoice.replaceChildren(...modelOptions(draft.inputs.nativeProvider));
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
    if (outsideFormDraft(event.target)) {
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
    multipleModels,
    compatibleModelIds,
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
    oauthLogin: oauthLogin.capture(),
    repositoryAccess: repositories.access(),
    scopedGrants: repositories.scopedGrants(),
    sharedGitAccess: repositories.sharedGitAccess(),
    directCredentialSources: directCredentialSources.capture(),
    savedConfiguration,
  });
  // A changed form, Preset variables changed and not used yet, or resources a refused Create
  // saved would lose work on reload.
  const unsavedDraft = (captured?: CreateAgentDraft) =>
    Boolean(captured?.touched || captured?.presetChoice?.touched || captured?.savedConfiguration);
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
      !requiresRepositories()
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
    const referenced = new Set(channelCredentialBindingKeys(values));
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
    // A supported channel's drawer binds its own credentials.
    const excludeKeys = CHANNEL_PROVIDERS.filter((provider) => provider.support(values).supported)
      .flatMap((provider) => provider.secretBindings)
      .map(({ key }) => key);
    const bindingKeys = channelCredentialBindingKeys(values).filter(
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
        field: createChannelCredentialBindingFields(context, {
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
  const usesModelSourcePicker = () => !binding;
  const dedicatedModelDelivery = () => installationCapabilities?.dedicatedModelDelivery;
  const supportsSavedProviders = () => installationCapabilities?.savedModelProviders === true;
  function modelDeliveryRefusal() {
    if (!capabilityDiscoveryDone) {
      return "The Console must check model credential delivery before you can add a credential.";
    }
    if (mode.value === "embedded") {
      return installationCapabilities?.openclaw?.embeddedModelSources === true
        ? ""
        : "This Installation does not support Embedded model credential delivery.";
    }
    return dedicatedModelDelivery()
      ? ""
      : "This Installation does not support Dedicated model credential delivery. Ask an administrator to configure delivery before adding a credential.";
  }
  const oauthDeliveryUnavailable = () =>
    !modelCredentialPolicy(mode.value, dedicatedModelDelivery(), "oauth").available;
  const usesExistingModelSource = () => usesModelSourcePicker() && !modelSourcePicker.creating;
  const hasUnrelatedCredentialSources = () => {
    const modelSourceId =
      binding?.method === "credential_source" ? binding.sourceId : modelCredentialSource?.id;
    return (
      presetNonDirectSources.some((entry) => entry.sourceId !== modelSourceId) ||
      directCredentialSources.hasRows() ||
      pluginFields.hasBoundAccounts()
    );
  };
  // Guided provisioning records the model Source from harnessAuth itself. Other Source
  // bindings and repository policy still need the full Agent draft path.
  const shouldProvision = () =>
    !repositories.scoped() &&
    !hasUnrelatedCredentialSources() &&
    mode.value === "dedicated" &&
    provisionableExecutionModes.has(mode.value);
  // Every step of a provisioning plan needs a ready Namespace, so the API would refuse it; a
  // draft plan still saves (finding 2007, #2867).
  const provisioningWaitsForNamespace = () => Boolean(notReady) && shouldProvision();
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
    (provisioningWaitsForNamespace() ||
      namespaceRefusesAgents() ||
      (Boolean(notReady) && usesModelSourcePicker()));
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
  const credentialLocksHarness = binding?.method === "runtime";
  // Kubernetes Compute refuses a Dedicated Agent it cannot place with "Dedicated Agents need
  // <setting> …" and then advises Embedded OpenClaw (finding 2391). Where this form cannot select
  // it (a Preset's binding or a saved Configuration fixes the
  // harness to Codex, or the installation's Sandbox Driver refuses Embedded execution), quote only
  // the requirement, as for a Sandbox Driver's setting refusal (findings 2392, 2396). A Compute
  // Driver's refusal of an operator-managed binding names what an operator changes instead.
  const followableRefusal = (text: string) => {
    if (binding?.method === "runtime" && text.startsWith(HARNESS_AUTH_REFUSAL)) {
      return runtimeBindingRefusal(text);
    }
    return !text.startsWith(PLACEMENT_REFUSAL) ||
      (!(capabilityDiscoveryDone && !openclawModeUsable("embedded")) &&
        (harness.value === "openclaw" || !(savedConfiguration || credentialLocksHarness)))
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
    const saved = Boolean(savedConfiguration || savedAgent || provisioningAttempt);
    const planLocked =
      pending ||
      Boolean(savedAgent) ||
      Boolean(provisioningAttempt) ||
      outcomeUnknown ||
      requestAdmitted;
    for (const node of form.querySelectorAll<
      HTMLInputElement | HTMLSelectElement | HTMLButtonElement | HTMLTextAreaElement
    >("button, input, select, textarea")) {
      // The Settings view follows the Configuration JSON's lock below.
      if (
        repositories?.section.contains(node) ||
        presetSection.contains(node) ||
        inSettingsView(node)
      ) {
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
    // Provider, model and template changes write the JSON; Settings shows what they wrote.
    configurationViews.setReadOnly(configuration.disabled);
    configurationViews.sync();
    for (const node of actions.querySelectorAll("button")) {
      node.disabled = pending;
    }
    developmentField.hidden = !shouldProvision() || Boolean(savedAgent);
    development.input.disabled = planLocked;
    if (developmentField.hidden) {
      development.input.checked = false;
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
    updateCatalogControl();
    pluginFields.setDisabled(planLocked);
    channelEditor.toggleAttribute("inert", planLocked || saved);
    proxyFieldsForControls?.setDisabled(planLocked || saved);
    channelEditor.setAttribute("aria-busy", pending ? "true" : "false");
    const usesPat = (binding?.method ?? authMethod.value) === "codex_pat";
    const usesOAuth = !binding && authMethod.value === "device_login";
    if (usesOAuth && modelSourcePicker.creating) {
      modelCredentialSource = oauthLogin.source;
    }
    oauthLogin.setActive(usesOAuth && modelSourcePicker.creating);
    oauthLogin.setDisabled(planLocked || saved || oauthDeliveryUnavailable());
    providerActions.hidden =
      context.installationAdmin !== true ||
      Boolean(binding) ||
      !supportsSavedProviders() ||
      namespacePermissions?.agents?.create === false;
    addProvider.disabled = nativeProvider.disabled;
    addProvider.setAttribute("aria-busy", String(loadingProviderTemplates));
    const provider = providers.selected();
    const named = providers.named();
    // The Codex Harness lock is applied below, after its hint is set.
    const modeNativelyDisabled =
      named ||
      mode.disabled ||
      nativeProvider.value === "anthropic" ||
      binding?.method === "runtime";
    // Why the harness choice is locked, without the request in flight: the hint must not change
    // while Create is pending, or it shifts the refusal the form just scrolled into view.
    const harnessChoiceLocked =
      saved || outcomeUnknown || requestAdmitted || credentialLocksHarness;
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
    // Anthropic hides it (finding 2392). A bound model credential also locks the
    // provider, so switching to OpenAI is not offered then either.
    codexOption.hidden =
      nativeProvider.value === "anthropic" || Boolean(provider && !providerSupportsCodex(provider));
    codexOption.disabled = codexOption.hidden;
    openclawOption.hidden = Boolean(provider && dedicatedRefused);
    openclawOption.disabled = openclawOption.hidden;
    const codexSelectable = !harnessChoiceLocked && !codexOption.disabled;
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
        harnessChoiceLocked || hasBoundModelCredential
          ? " Ask an operator to change that setting."
          : " Choose OpenAI with the Codex harness, or ask an operator to change that setting.";
    }
    const modeRefusal =
      named && (!provider || !supportsSavedProviders())
        ? "The saved provider is unavailable. Choose another provider or refresh the page."
        : named && harness.selectedOptions[0]?.disabled
          ? "This Harness cannot use the saved provider. Choose a compatible Harness or another provider."
          : sandboxDriverOutage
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
    const needsRepositoryRecovery =
      !savedAgent && (repositoryRetryLocked() || repositories.missingRequiredSelection());
    recovery.hidden = Boolean(savedAgent) || !requiresRepositories();
    if (!recovery.hidden && savedConfiguration) {
      setText(recoveryMessage, repositoryRecoveryHint(savedConfiguration.id));
    }
    if (capabilitiesSettled()) {
      let nextStatus = "";
      if (namespaceCapabilityFailure) {
        nextStatus = namespaceCapabilityFailure;
      } else if (!savedAgent && namespaceRefusesAgents()) {
        nextStatus = notReady?.missing
          ? "Create Agent is unavailable until you choose another Namespace."
          : namespaceEnded()
            ? "This Namespace cannot hold new Agents, so Create Agent is unavailable."
            : "Create Agent is unavailable until this Namespace is ready.";
      } else if (needsRepositoryRecovery) {
        // The recovery panel gives the next step instead of promising a save or deployment.
        nextStatus = "";
      } else if (!modeUnavailable && repositories.scoped()) {
        if (!repositories.hasValidSelection()) {
          nextStatus = repositories.draftSelectionHint();
        } else {
          nextStatus = repositories.bindings().length
            ? "Save the Agent and its GitHub access as a draft. OCE prepares the credential Source when you deploy."
            : "Save this account on the draft. To grant access through this account, select repositories and deploy the draft.";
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
          : presetModelSource || usesExistingModelSource()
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
      if (provider) {
        const format =
          provider.protocol === "openai-responses" ? "OpenAI Responses" : "OpenAI Chat Completions";
        return `${format} · Dedicated execution · ${provider.baseUrl}`;
      }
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
    nativeProvider.disabled ||= hasBoundModelCredential;
    authMethod.disabled ||= named;
    authMethodField.hidden = named;
    apiKeyOption.textContent =
      nativeProvider.value === "anthropic" ? "Anthropic API key" : "OpenAI API key";
    patOption.hidden = harness.value !== "codex";
    patOption.disabled = harness.value !== "codex" || dedicatedModelDelivery() === "interceptor";
    oauthOption.hidden = harness.value !== "codex";
    oauthOption.disabled = harness.value !== "codex" || oauthDeliveryUnavailable();
    const existingSource = usesExistingModelSource();
    const policy = selectedModelPolicy();
    const refusal = modelDeliveryRefusal();
    const unconfirmed =
      usesModelSourcePicker() && !usesOAuth && context.drafts.get(enrollmentKey) === true;
    modelSourcePicker.setAddNewLabel(usesOAuth ? "Sign in with OAuth" : "Add new credential…");
    modelSourcePicker.setAddNewDisabled(
      Boolean(savedConfiguration || notReady || refusal) ||
        !policy.available ||
        unconfirmed ||
        modeUnavailable,
    );
    modelSourcePicker.setActive(
      usesModelSourcePicker() && (!named || Boolean(provider)),
      policy.purpose,
    );
    modelSourcePicker.setDisabled(planLocked);
    let hint = "";
    if (unconfirmed) {
      hint =
        "Credential Source creation has an unknown outcome. Check Credential Sources and reload before creating another Source.";
    } else if (usesModelSourcePicker() && notReady) {
      hint = "Creating a Credential Source requires a ready Namespace.";
    } else if (usesModelSourcePicker() && refusal) {
      hint = refusal;
    } else if (harness.value === "openclaw" && mode.value === "embedded") {
      hint = EMBEDDED_SOURCE_HINT;
    } else if (usesOAuth && oauthDeliveryUnavailable()) {
      hint =
        dedicatedModelDelivery() === "interceptor"
          ? "This model delivery profile supports a static API key only. Select API key authentication."
          : "This model delivery profile supports static credentials only. Select an API key or an imported service account token.";
    } else if (usesPat && dedicatedModelDelivery() === "interceptor") {
      hint =
        "This model delivery profile does not support service account tokens. Select an API key.";
    } else if (
      existingSource &&
      harness.value === "codex" &&
      (dedicatedModelDelivery() === "direct" || dedicatedModelDelivery() === "interceptor")
    ) {
      hint = STARTUP_MODEL_DESTINATION_HINT;
    } else if (
      existingSource &&
      modelSourcePicker.summary?.modelPreset === "openai" &&
      harness.value === "codex" &&
      dedicatedModelDelivery() === "proxy"
    ) {
      hint = CODEX_SOURCE_DESTINATION_HINT;
    }
    modelSourceHint.textContent = hint;
    modelSourceHint.hidden = !hint;
    startOver.disabled = planLocked || saved;
    // Shown only while it can act, so no unavailable action sits in the refusal.
    changePresetVariables.hidden = startOver.disabled;
    // A Preset replaces the form, so it is chosen only while Start over could be.
    presets.setLocked(startOver.disabled);
    if (!binding) {
      const showList = named || multipleModels;
      compatibleModelDiscovery.hidden =
        harness.value !== "openclaw" ||
        nativeProvider.value !== "openai" ||
        providers.named() ||
        usesCodexLogin();
      loadModels.disabled = planLocked || Boolean(savedConfiguration);
      modelBaseUrl.disabled = loadModels.disabled;
      modelListKey.disabled = loadModels.disabled;
      toggleModel.hidden = showList || !useModelChoices;
      choiceField.hidden = showList || manualModel;
      modelField.hidden = showList || !manualModel;
      model.required = !showList && manualModel;
      modelChoice.required = !showList && !manualModel;
      toggleMultiple.hidden = named;
      toggleMultiple.disabled ||= Boolean(savedConfiguration);
      providers.retry.disabled = planLocked || Boolean(savedConfiguration);
      checklist.fields.hidden = !showList || providers.blocked;
      checklist.fields.disabled =
        checklist.fields.hidden || planLocked || Boolean(savedConfiguration);
      if (showList) {
        const values = parseObject(configuration);
        checklist.fields.inert = !values;
        const selected = configuredChoices(values);
        const ids =
          nativeProvider.value === "anthropic"
            ? MODEL_CHOICES.anthropic
            : nativeProvider.value === "openai" && compatibleModelIds.length > 0
              ? [...new Set([...compatibleModelIds, ...selected])]
              : MODEL_CHOICES.openai;
        const offered = named
          ? offeredModels()
          : [...new Set([...ids, ...selected])].map((id) => ({ id }));
        checklist.render(offered, model.value, selected, providers.manual);
        setText(
          toggleMultiple,
          selected.size > 1 ? "Use only the default model" : "Choose one model",
        );
      } else {
        setText(toggleMultiple, "Choose multiple models");
      }
      toggleModel.textContent = manualModel
        ? "Choose a model from the list"
        : "Enter model ID manually";
      toggleModel.disabled ||= Boolean(savedConfiguration);
    }
    reloadRepositories.disabled = pending || outcomeUnknown;
    startNewDraft.disabled = pending || outcomeUnknown;
    repositories.setDisabled(planLocked || repositoryRetryLocked());
    directCredentialSources.setDisabled(planLocked);
    const submitUnavailable =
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
      Boolean(provisioningAttempt);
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
    let submitReason: HTMLElement | null = null;
    if (
      !savedAgent &&
      capabilitiesSettled() &&
      (namespaceRefusesAgents() ||
        (!needsRepositoryRecovery && !selectedModeUnavailable() && provisioningWaitsForNamespace()))
    ) {
      submitReason = capabilityStatus;
    } else if (capabilityDiscoveryDenied && !capabilitiesUnreadable && !accessStatus.hidden) {
      // The refused Installation read's block above the form says why Create waits (finding 2092).
      submitReason = accessStatus;
    } else if (needsRepositoryRecovery) {
      submitReason = repositoryBlock.hidden ? recoveryMessage : repositoryBlock;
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
    retryProvisioning.hidden = !provisioningAttempt;
    retryProvisioning.disabled = pending || !provisioningAttempt;
    retryCapabilityDiscovery.hidden =
      !namespaceCapabilityFailure && (!capabilityDiscoveryFailed || capabilityDiscoveryDenied);
    retryCapabilityDiscovery.disabled = pending;
    retryPermissionCheck.disabled = pending || permissionsReading;
    submit.hidden = credentialGrantRefused;
    submit.textContent = savedAgent
      ? "Retry credential access"
      : repositories.usesDraftAction()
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
  plugins.addEventListener("input", updateControls);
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
        active === feedback)
    ) {
      revealField(line);
      line.tabIndex = -1;
      line.focus({ preventScroll: true });
      line.scrollIntoView({ block: "nearest" });
    }
  }
  async function validateAgentPlan(body: Record<string, unknown>) {
    await request(`${namespacePath(namespaceId)}/agents/validate`, {
      method: "POST",
      expectedStatus: 204,
      body,
    });
  }

  function selectedModelPolicy() {
    const method = authMethod.value;
    const provider = providers.selected();
    if (provider) {
      return {
        purpose: provider,
        preset: undefined,
        available: supportsSavedProviders(),
      };
    }
    return modelCredentialPolicy(
      mode.value,
      dedicatedModelDelivery(),
      method === "api_key" || method === "codex_pat" ? method : "oauth",
    );
  }

  function modelCredentialHelp() {
    const provider = providers.selected();
    if (provider) {
      return `Use an API key for ${provider.displayName} at ${provider.baseUrl}. The Connection Template controls where the Agent can use this key.`;
    }
    if (authMethod.value === "codex_pat") {
      return element(
        "p",
        { className: "hint" },
        "Use a workspace service account token for Dedicated Codex. In ",
        element(
          "a",
          { href: "https://admin.openai.com/", target: "_blank", rel: "noopener noreferrer" },
          "OpenAI admin",
        ),
        ", choose your workspace, open Service accounts, and create a token with Codex scope.",
      );
    }
    if (nativeProvider.value === "anthropic") {
      return "Use an Anthropic API key for Embedded OpenClaw.";
    }
    return element(
      "p",
      { className: "hint" },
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
  }

  function openModelCredentialDialog() {
    const provider = providers.selected();
    if (provider) {
      void addProviderCredential(context, provider, modelSourcePicker, openKeyDialog);
    } else {
      openKeyDialog();
    }
  }

  function openKeyDialog(connectionTemplateId?: string) {
    const policy = selectedModelPolicy();
    const agentName = name.value.trim();
    const method = authMethod.value;
    openStaticCredentialSourceDialog(context, {
      anchor: modelSourcePicker.control,
      preset: policy.preset,
      connectionTemplateId,
      initialName: agentName && `${Array.from(agentName).slice(0, 150).join("")} model credential`,
      isCurrent: () =>
        !notReady &&
        !selectedModeUnavailable() &&
        authMethod.value === method &&
        selectedModelPolicy().purpose === policy.purpose,
      deliveryHint: modelCredentialHelp(),
      async beforeCreate() {
        const values = parseObject(configuration);
        if (!values) {
          throw new Error("Fix the Configuration JSON before adding a model credential.");
        }
        // The Agent name, model and other bindings may still be incomplete. Check placement
        // before custody. Agent save checks the complete plan with the confirmed Source ID.
        try {
          await validateAgentPlan({
            configuration: { kind: "agent", values },
            ...providerReference(),
            executionMode: mode.value,
            harnessAuth: { method },
          });
        } catch (cause) {
          const failure = requestFailure(cause);
          if (failure.status === 401) {
            throw cause;
          }
          throw new Error(
            withRequestId(followableRefusal(rejectionMessage(cause)), failure.requestId),
            { cause },
          );
        }
      },
      onCreated(source) {
        modelSourcePicker.selectCreated(source);
        modelSourceStatus.textContent = `Credential Source saved: ${source.id}. It remains in Credentials if you discard this draft.`;
      },
      onUnconfirmed() {
        // Never retain the secret or replay an uncertain create on a restored form.
        const capture = () => true;
        context.drafts.track(enrollmentKey, capture);
        context.drafts.unsavedWhen(enrollmentKey, () => false);
        context.drafts.record(enrollmentKey, capture);
      },
      onBusy(busy) {
        modelEnrollmentPending = busy;
        pending = busy;
        if (context.isCurrent()) {
          updateControls();
        }
      },
    });
  }

  function showSavedStatus() {
    savedStatus.replaceChildren(
      ...[
        [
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
  if (savedConfiguration) {
    showSavedStatus();
  }
  renderChannelEditor();
  async function loadInstallationCapabilities() {
    capabilityDiscoveryDone = false;
    capabilityDiscoveryFailed = false;
    capabilityDiscoveryDenied = false;
    namespaceCapabilityFailure = undefined;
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
  async function loadProviders(createdId?: string) {
    const previous = nativeProvider.value;
    if (!(await providers.load(openclawModeUsable("dedicated")))) {
      return false;
    }
    // Switch before restoring the draft so we don't requery the previous provider with its key.
    if (
      createdId &&
      !nativeProvider.disabled &&
      nativeProvider.value === previous &&
      providers.select(createdId)
    ) {
      return true;
    }
    if (providers.named()) {
      modelChoice.replaceChildren(...modelOptions());
      modelChoice.value = model.value;
      refreshProviderModels();
    }
    return false;
  }
  async function addModelProvider() {
    if (loadingProviderTemplates || presets.refuseUnused()) {
      return;
    }
    const isCurrent = () => context.isCurrent() && addProvider.isConnected;
    loadingProviderTemplates = true;
    providerActionStatus.textContent = "Loading Connection Templates…";
    updateControls();
    try {
      const templates = await providerTemplates(context);
      if (!isCurrent()) {
        return;
      }
      providerActionStatus.textContent = "";
      if (nativeProvider.disabled) {
        return;
      }
      openModelProviderEditor(context, {
        parent: context.view,
        templates,
        onReload: () => void loadProviders(),
        async onSaved(saved) {
          const selected = await loadProviders(saved.id);
          if (!isCurrent()) {
            return;
          }
          providerActionStatus.textContent = selected
            ? "Model provider saved. Choose a matching Model credential."
            : "Model provider saved. Check its availability in the Provider list.";
        },
      });
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      if (requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
      providerActionStatus.textContent =
        "Could not load Connection Templates. Select Add model provider to retry.";
    } finally {
      loadingProviderTemplates = false;
      if (isCurrent()) {
        updateControls();
      }
    }
  }
  function afterCapabilities() {
    if (!binding && supportsSavedProviders() && namespacePermissions?.agents?.create !== false) {
      void loadProviders();
    }
    // A mode the form chose but the Installation refuses becomes the usable one, if any.
    if (
      openclawExecutionModes !== undefined &&
      modeDefaulted &&
      harness.value === "openclaw" &&
      !embeddedRequired() &&
      !providers.named() &&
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
    } else if (!savedConfiguration && !savedAgent) {
      context.permissions = namespacePermissions;
      renderCreateAgent(context);
    } else {
      showAccess("danger", agentCreateDenied(namespacePermissions));
      // The block above gives the reason; the held repository line no longer waits for anything.
      repositories.refuse();
    }
  }
  // A member cannot read the Installation, so the Namespace answers the capabilities Agent create
  // needs. If discovery fails, the member can retry this scoped read without retrying an
  // Installation read they are not allowed to perform. Admission remains authoritative.
  async function loadNamespaceCapabilities() {
    namespaceCapabilityFailure = undefined;
    capabilityStatus.textContent = "";
    updateControls();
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
      if (!context.isCurrent()) {
        return;
      }
      if (requestFailure(error).status === 401) {
        context.onExpired();
        return;
      }
      namespaceCapabilityFailure = `Agent capabilities unavailable. ${message(error)} Retry the capability check before enrolling a credential.`;
    } finally {
      if (context.isCurrent()) {
        updateControls();
      }
    }
  }
  async function rereadPermissions() {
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
        status: savedStatus,
        namespaceId,
        attempt,
        retryUrl,
        isCurrent: context.isCurrent,
      });
      focusFeedbackLine(savedStatus);
      const { agentId, revisionId, tab } = await finishing;
      if (!context.isCurrent()) {
        return;
      }
      provisioningAttempt = null;
      repositories.recordSuccessfulSave();
      context.navigate(`agents/${agentId}?revision=${revisionId}&tab=${tab}`);
    } catch (cause) {
      const error = {
        ...requestFailure(cause),
        message: cause instanceof Error ? cause.message : "",
      };
      const terminal = cause instanceof ProvisioningFailure ? cause : undefined;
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
      // cancelled or handed off, or whose credential was deleted; that job can never finish. A
      // refusal that names its reason is shown as sent; a race in the store can still
      // answer with the generic conflict text, which keeps the fixed sentence.
      const retryRefused = retrying && error.status === 409;
      const retryRefusal =
        error.serverMessage !== undefined && error.serverMessage !== GENERIC_CONFLICT
          ? error.serverMessage
          : "The provisioning job can no longer be retried.";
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
      } else if (retryRefused) {
        detail = `${retryRefusal} Select Create Agent to submit a new request.`;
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
        if (savedConfiguration || savedAgent) {
          showSavedStatus();
        } else {
          savedStatus.textContent = "";
        }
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
        if (terminal?.failed || retryRefused) {
          // The failed job keeps this request ID; an edited form needs a new one.
          provisioningRequestId = createClientRequestId();
          requestAdmitted = false;
        }
        admittedAttempt = requestAdmitted && attempt.statusUrl ? attempt : undefined;
        if (!requestAdmitted) {
          development.input.checked = false;
        }
      }
      // A job that names its Agent created one, which a kept draft must not create again.
      if (!terminal?.job.agentId) {
        keepDraftAfterRefusal();
      }
    } finally {
      if (context.isCurrent()) {
        pending = false;
        updateControls();
        if (refusedInConfiguration) {
          focusConfiguration();
        }
      }
    }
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
    // The Workspace tab's check, naming the file; validateFields opens the Workspace files tab
    // to it (finding 2341).
    for (const [filename, input] of workspaceInputs) {
      input.setCustomValidity(workspaceFileProblem(filename, input.value));
    }
    plugins.setCustomValidity(shouldProvision() ? (pluginFields.toolSelectionProblem() ?? "") : "");
    // A Preset chosen and not used is not in this draft: the reader uses it or goes back first.
    if (presets.refuseUnused()) {
      return;
    }
    if (
      pending ||
      !gatewayCredentialBindings.valid() ||
      outcomeUnknown ||
      provisioningAttempt ||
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
    if (!savedAgent && !repositories.validate()) {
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
    if (providers.blocked && !savedAgent) {
      revealField(providers.notice);
      modelSourcePicker.control.focus();
      return;
    }
    // Use the current credential's results at submit, not the first lookup in an editable draft.
    if (harness.value === "openclaw" && providers.selected()?.discovery && !savedConfiguration) {
      applyDiscoveredContextWindows(values);
    }
    if (!model.value.trim()) {
      feedback.textContent =
        "Choose an available model or enter a model ID before creating the Agent.";
      return;
    }
    const selected = configuredModelSelection(values);
    const primaryModel = modelPrimary(selected);
    const fallbackPrefixes =
      harness.value === "codex" ? ["openai/", "codex/"] : [`${providerFamily()}/`];
    // Bound Codex Presets may use either supported provider prefix; OpenClaw keeps its provider.
    const primaryPrefixes = hasBoundModelCredential
      ? fallbackPrefixes
      : [`${modelProviderKey(values)}/`];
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
      mode.value === "dedicated" &&
      dedicatedModelDelivery() === "proxy" &&
      modelSourcePicker.summary?.modelPreset === "openai" &&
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
      ...providerReference(),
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
    const harnessAuth: HarnessAuthBinding | undefined =
      binding ??
      (modelCredentialSource?.kind === "credential_source"
        ? { method: "credential_source", sourceId: modelCredentialSource.id }
        : undefined);
    if (!harnessAuth) {
      feedback.textContent =
        authMethod.value === "device_login" && modelSourcePicker.creating
          ? "Complete ChatGPT sign-in before creating the Agent."
          : "Choose a Credential Source before creating the Agent.";
      return;
    }
    pending = true;
    createPending = true;
    updateControls();
    feedback.textContent = "";
    // Before anything is saved, ask the API whether Agent create would refuse these plugin
    // selections or initial workspace files with this Configuration. A refusal then leaves the
    // whole form editable, the Configuration included, instead of a saved Configuration this
    // form can no longer change (finding 1863). Provisioning admits its plan in one request
    // before it saves a Configuration, with its own rules, so it needs no preflight.
    if (!savedConfiguration && !savedAgent && !shouldProvision()) {
      try {
        await validateAgentPlan({
          name: body.name,
          ...providerReference(),
          // Validate the same Configuration credential bindings before saving anything.
          configuration: { kind: "agent", values, secretBindings: bindings },
          executionMode: body.executionMode,
          ...(body.networkProxy === undefined ? {} : { networkProxy: body.networkProxy }),
          initialWorkspaceFiles: body.initialWorkspaceFiles,
          ...(body.plugins ? { plugins: body.plugins } : {}),
          ...(body.pluginApprovers ? { pluginApprovers: body.pluginApprovers } : {}),
          harnessAuth,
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
    let refusedInConfiguration = false;
    try {
      if (!savedAgent && shouldProvision()) {
        const plan = {
          requestId: provisioningRequestId,
          development: development.input.checked,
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
        // The API stores these values unchanged and makes the default credential delivery explicit.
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
        // The next step grants this principal access to applicable Credential Sources. Confirm the
        // response belongs to this create before using it, and leave an uncertain write locked.
        const { id, servicePrincipalId } = created;
        if (
          created.namespaceId !== namespaceId ||
          created.name !== body.name ||
          created.modelProviderId !== body.modelProviderId ||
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
      const modelGrant: CredentialSourceReference | undefined =
        harnessAuth.method === "credential_source" &&
        mode.value === "dedicated" &&
        dedicatedModelDelivery() === "proxy"
          ? { kind: "credential_source", namespaceId, id: harnessAuth.sourceId }
          : undefined;
      const directSourceGrants: CredentialSourceReference[] = (credentialSources ?? [])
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
      const knownRejection = [400, 403, 404, 409, 429].includes(error.status ?? 0);
      outcomeUnknown = mutationStarted && !knownRejection && error.status !== 401;
      if (!context.isCurrent()) {
        return;
      }
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      // A refused grant on a saved Agent shows this text only to an Installation administrator (a
      // member sees MEMBER_GRANT_REFUSED below), so its denial names nobody to ask (finding 2113).
      const detail = savedAgent
        ? `The Agent was created, but credential access is not confirmed. ${administratorMessage(cause)} Retry credential access, or open the saved Agent and check access to its model and channel credentials.`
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
        setRepositoryRetry(repositoryBindings.length ? "reload-required" : undefined);
      } else if (outcomeUnknown || savedAgent) {
        repositoryRetry = undefined;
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
      feedback.textContent = refusedInConfiguration
        ? ""
        : (memberGrantRefused ? MEMBER_GRANT_REFUSED : detail) +
          guidance +
          (error.requestId ? ` ${requestIdText(error.requestId)}` : "");
      if (!refusedInConfiguration && !savedAgent) {
        offerPresetVariableChange(
          typeof responseFields(cause).refusal === "string" ? undefined : error.serverMessage,
        );
      }
      focusFeedbackLine(feedback);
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
    developmentField,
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
