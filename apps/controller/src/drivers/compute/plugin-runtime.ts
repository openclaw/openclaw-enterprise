import {
  type AgentRevision,
  assertExecutionAdmission,
  CODEX_PLUGIN_DRIVER_IMPLEMENTATION,
  OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION,
  type PluginDesiredState,
  pluginRuntimeHarnessRequirement,
  validPluginRevisionState,
  validPluginApprovers,
} from "@openclaw-enterprise/contracts";
import { codexApprovalPolicy } from "@openclaw-enterprise/occ";
import {
  type CodexPublicGithubRead,
  PUBLIC_GITHUB_READ_SKILL,
  publicGithubReadSkill,
} from "../repo/github/public-read/codex.ts";
import { harnessEgressEnrollment, type HarnessEgressEnrollment } from "./egress-enrollment.ts";
import type { NativePluginInput } from "./kubernetes/codex-imported-plugins-runtime.ts";
import {
  IMPORTED_CODEX_MARKETPLACE,
  type CodexMarketplacePlan,
  planCodexMarketplace,
} from "./kubernetes/codex-local-marketplace.ts";

export const PLUGIN_RUNTIME_DIRECTORY = "/etc/openclaw/plugin-runtime";
export const PLUGIN_RUNTIME_MANIFEST = "runtime.json";
export const PLUGIN_RUNTIME_CODEX_CONFIG = "config.toml";
export const PLUGIN_RUNTIME_ENVIRONMENT = "OPENCLAW_PLUGIN_RUNTIME_JSON";
export const PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT = "OPENCLAW_PLUGIN_RUNTIME_MANIFEST";
export const PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT = "OPENCLAW_PLUGIN_CODEX_CONFIG_TOML";
export const PLUGIN_RUNTIME_READY_MARKER_ENVIRONMENT = "OPENCLAW_PLUGIN_READY_MARKER";
export const PLUGIN_RUNTIME_READY_MARKER = "/tmp/openclaw-plugin-runtime-ready";

const MAX_DOCKER_PLUGIN_RUNTIME_BYTES = 64 * 1024;
const CODEX_NO_PLUGIN_FEATURES_TOML = `[features]
apps = false
plugins = false
remote_plugin = false

[apps._default]
enabled = false
`;
const CODEX_SELECTED_PLUGIN_FEATURES_TOML = `[features]
apps = true
plugins = true
remote_plugin = true

[apps._default]
enabled = false
`;
const CODEX_PLUGIN_DEFAULTS_TOML = `
[plugins._default]
enabled = false
`;

export interface CodexRepositoryBrokerNetworkPolicy {
  readonly host: string;
  readonly domains: Readonly<Record<string, "allow" | "deny">>;
}

export interface CodexModelEndpoint {
  readonly baseUrl: string;
  readonly modelProvider: "openai-compatible";
  readonly supportsStandaloneWebSearch?: true;
}

export type PluginRuntimeSpec =
  | {
      readonly kind: "openclaw";
      readonly selections: PluginDesiredState;
      readonly importedReleases?: NonNullable<AgentRevision["plugins"]>["importedReleases"];
      readonly pluginApprovers?: AgentRevision["pluginApprovers"];
    }
  | {
      readonly kind: "codex";
      readonly selections: PluginDesiredState;
      readonly importedReleases?: NonNullable<AgentRevision["plugins"]>["importedReleases"];
      // Compute sends only sanitized descriptors and material to the Harness.
      readonly nativePlugins?: CodexMarketplacePlan;
      readonly approvalPolicy?: string | undefined;
      readonly pluginApprovers?: AgentRevision["pluginApprovers"];
      readonly repositoryBrokerNetworkPolicy?: CodexRepositoryBrokerNetworkPolicy;
      readonly publicGithubRead?: CodexPublicGithubRead;
      readonly modelEndpoint?: CodexModelEndpoint;
      readonly providerTools?: "none";
      readonly egressEnrollment?: HarnessEgressEnrollment;
    };

function validateDriverMatchesRuntime(
  revision: Readonly<AgentRevision>,
  runtime: PluginRuntimeSpec,
): void {
  const [implementation, artifacts, driver] =
    runtime.kind === "codex"
      ? [CODEX_PLUGIN_DRIVER_IMPLEMENTATION, "Codex plugin runtime artifacts", "Codex PluginDriver"]
      : [
          OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION,
          "OpenClaw plugin runtime artifacts",
          "OpenClaw PluginDriver",
        ];
  const harness = pluginRuntimeHarnessRequirement(implementation, revision.harness);
  if (harness !== undefined) {
    throw new Error(`${artifacts} require ${harness}.`);
  }
  if (revision.plugins?.driver.implementation !== implementation) {
    throw new Error(`${artifacts} require the ${driver}.`);
  }
}

export function usesNativeCodexPlugins(revision: Readonly<AgentRevision>) {
  return (
    revision.harness.id === "codex" &&
    revision.harness.mode === "dedicated" &&
    revision.plugins?.driver.implementation === OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION
  );
}

function runtimeWithoutHostedPlugins(
  revision: Readonly<AgentRevision>,
  repositoryBrokerNetworkPolicy?: CodexRepositoryBrokerNetworkPolicy,
  openaiBaseUrl?: string,
  publicGithubRead?: CodexPublicGithubRead,
): PluginRuntimeSpec | undefined {
  if (!validPluginApprovers(revision.pluginApprovers)) {
    throw new Error("AgentRevision plugin approvers are invalid.");
  }
  if (revision.harness.id === "codex" && revision.harness.mode === "dedicated") {
    return {
      kind: "codex",
      selections: {},
      ...(revision.plugins && {
        importedReleases: revision.plugins.importedReleases,
        nativePlugins: planCodexMarketplace(
          revision.plugins.importedReleases ?? {},
          revision.plugins.plugins,
        ),
      }),
      approvalPolicy: codexSessionApprovalPolicy(revision),
      ...(revision.egressPlan === undefined
        ? {}
        : {
            providerTools: protectedProviderTools(revision),
            egressEnrollment: harnessEgressEnrollment(revision.egressPlan),
          }),
      ...(revision.pluginApprovers === undefined
        ? {}
        : { pluginApprovers: revision.pluginApprovers }),
      ...(openaiBaseUrl === undefined
        ? {}
        : { modelEndpoint: { baseUrl: openaiBaseUrl, modelProvider: "openai-compatible" } }),
      ...(repositoryBrokerNetworkPolicy === undefined ? {} : { repositoryBrokerNetworkPolicy }),
      ...(publicGithubRead === undefined ? {} : { publicGithubRead }),
    };
  }
  if (repositoryBrokerNetworkPolicy !== undefined) {
    throw new Error("Repository credential broker network policy requires Codex plugin runtime.");
  }
  if (
    revision.pluginApprovers !== undefined &&
    revision.harness.id === "openclaw" &&
    (revision.harness.mode === "embedded" || revision.harness.mode === "dedicated")
  ) {
    return { kind: "openclaw", selections: {}, pluginApprovers: revision.pluginApprovers };
  }
  return undefined;
}

export function pluginRuntimeSpecForRevision(
  revision: Readonly<AgentRevision>,
  repositoryBrokerNetworkPolicy?: CodexRepositoryBrokerNetworkPolicy,
  openaiBaseUrl?: string,
  publicGithubRead?: CodexPublicGithubRead,
): PluginRuntimeSpec | undefined {
  assertExecutionAdmission(revision);
  if (publicGithubRead !== undefined && revision.executionAdmission.mode !== "unprotected") {
    throw new Error("The public GitHub reader cannot be selected for protected execution.");
  }
  const state = revision.plugins;
  if (!validPluginRevisionState(state)) {
    throw new Error("AgentRevision plugin selections are invalid.");
  }
  if (state === undefined || usesNativeCodexPlugins(revision)) {
    return runtimeWithoutHostedPlugins(
      revision,
      repositoryBrokerNetworkPolicy,
      openaiBaseUrl,
      publicGithubRead,
    );
  }
  if (!validPluginApprovers(revision.pluginApprovers)) {
    throw new Error("AgentRevision plugin selections are invalid.");
  }
  if (
    repositoryBrokerNetworkPolicy !== undefined &&
    state.driver.implementation !== "occ/codex-plugin"
  ) {
    throw new Error("Repository credential broker network policy requires the Codex PluginDriver.");
  }
  const runtime: PluginRuntimeSpec =
    state.driver.implementation === "occ/codex-plugin"
      ? {
          kind: "codex",
          selections: state.plugins,
          approvalPolicy: codexSessionApprovalPolicy(revision),
          ...(revision.egressPlan === undefined
            ? {}
            : {
                providerTools: protectedProviderTools(revision),
                egressEnrollment: harnessEgressEnrollment(revision.egressPlan),
              }),
          pluginApprovers: revision.pluginApprovers,
          ...(openaiBaseUrl === undefined
            ? {}
            : { modelEndpoint: { baseUrl: openaiBaseUrl, modelProvider: "openai-compatible" } }),
          ...(repositoryBrokerNetworkPolicy === undefined ? {} : { repositoryBrokerNetworkPolicy }),
          ...(publicGithubRead === undefined ? {} : { publicGithubRead }),
        }
      : {
          kind: "openclaw",
          selections: state.plugins,
          pluginApprovers: revision.pluginApprovers,
          ...(state.importedReleases && { importedReleases: state.importedReleases }),
        };
  validateDriverMatchesRuntime(revision, runtime);
  return runtime;
}

function protectedProviderTools(revision: Readonly<AgentRevision>): "none" {
  const routes = revision.egressPlan?.routes;
  if (
    routes === undefined ||
    routes.some(({ binding: { grant } }) =>
      grant.kind === "inference"
        ? grant.providerTools !== "none"
        : grant.kind !== "prepared_scope" &&
          grant.kind !== "github_repository_metadata" &&
          grant.kind !== "credential_free_repository_metadata",
    )
  ) {
    throw new Error("Unsupported protected inference tool grant.");
  }
  return "none";
}

// The admission rule (codexApprovalPolicy), checked again on the revision being prepared.
function codexSessionApprovalPolicy(revision: Readonly<AgentRevision>): string | undefined {
  return codexApprovalPolicy(
    revision.configuration,
    (setting, requirement) => new Error(`Configuration setting ${setting} ${requirement}.`),
  );
}

function localPluginToml(plugins: CodexMarketplacePlan) {
  const lines = [
    "[features]",
    "apps = false",
    "plugins = true",
    "remote_plugin = false",
    "",
    "[apps._default]",
    "enabled = false",
    CODEX_PLUGIN_DEFAULTS_TOML,
  ];
  for (const {
    descriptor: { name, servers },
  } of plugins) {
    const key = "plugins." + JSON.stringify(name + "@" + IMPORTED_CODEX_MARKETPLACE);
    lines.push("[" + key + "]", "enabled = true");
    for (const server of servers) {
      lines.push(
        "",
        "[" + key + ".mcp_servers." + JSON.stringify(server.name) + "]",
        "enabled_tools = " + JSON.stringify(server.tools),
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function codexToml(
  runtime: Extract<PluginRuntimeSpec, { readonly kind: "codex" }>,
  approvalPolicy: string | undefined,
  pluginDefaults: boolean,
  enableFeatures = Object.values(runtime.selections).some((selection) => selection.enabled),
): string {
  const plugins = runtime.nativePlugins?.length
    ? localPluginToml(runtime.nativePlugins)
    : `${
        enableFeatures ? CODEX_SELECTED_PLUGIN_FEATURES_TOML : CODEX_NO_PLUGIN_FEATURES_TOML
      }${pluginDefaults ? CODEX_PLUGIN_DEFAULTS_TOML : ""}`;
  const configuration =
    (runtime.providerTools === "none" ? 'web_search = "disabled"\n\n' : "") +
    (approvalPolicy === undefined
      ? plugins
      : `approval_policy = ${JSON.stringify(approvalPolicy)}\n\n${plugins}`);
  const endpoint = runtime.modelEndpoint;
  if (
    runtime.providerTools === "none" &&
    runtime.egressEnrollment?.inference === true &&
    endpoint === undefined
  ) {
    throw new Error("Protected inference requires an explicit normalized model endpoint.");
  }
  return endpoint === undefined
    ? configuration
    : `model_provider = ${JSON.stringify(endpoint.modelProvider)}\n\n${configuration}\n[model_providers.${endpoint.modelProvider}]\nname = "OpenAI-compatible"\nbase_url = ${JSON.stringify(endpoint.baseUrl)}\nwire_api = "responses"\nrequires_openai_auth = true\nsupports_websockets = false\n${endpoint.supportsStandaloneWebSearch === true && runtime.providerTools !== "none" ? "supports_standalone_web_search = true\n" : ""}${runtime.providerTools === "none" ? "request_max_retries = 0\nstream_max_retries = 0\n" : ""}`;
}

/**
 * The session policy the pinned Gateway runs for a configured `appServer.approvalPolicy`
 * (see `apps/controller/src/gateway/codex-approval-policy.ts`). Native startup reads it before
 * the Gateway can create a session, so its reviewer checks see the same policy. The Gateway
 * runs `on-failure` as `on-request`; other choices, including incompatible ones that
 * readiness rejects, are kept.
 */
function nativeCodexApprovalPolicy(approvalPolicy: string | undefined): string | undefined {
  return approvalPolicy === "on-failure" ? "on-request" : approvalPolicy;
}

function codexConfigurationToml(runtime: PluginRuntimeSpec): string | undefined {
  return runtime.kind === "codex"
    ? codexToml(runtime, nativeCodexApprovalPolicy(runtime.approvalPolicy), true)
    : undefined;
}

function configMapData(
  runtime: PluginRuntimeSpec,
  codexConfig: string | undefined,
  nativeInput?: NativePluginInput,
): Readonly<Record<string, string>> {
  return Object.freeze({
    [PLUGIN_RUNTIME_MANIFEST]: JSON.stringify(runtimeManifest(runtime, nativeInput)),
    ...(codexConfig === undefined ? {} : { [PLUGIN_RUNTIME_CODEX_CONFIG]: codexConfig }),
    ...(runtime.kind === "codex" && runtime.publicGithubRead !== undefined
      ? { [PUBLIC_GITHUB_READ_SKILL]: publicGithubReadSkill(runtime.publicGithubRead) }
      : {}),
  });
}

export function pluginRuntimeConfigMapData(
  runtime: PluginRuntimeSpec,
  nativeInput?: NativePluginInput,
): Readonly<Record<string, string>> {
  return configMapData(runtime, codexConfigurationToml(runtime), nativeInput);
}

/**
 * The complete data earlier controllers rendered for this runtime, when it differs from
 * the current rendering. A revision's plugin-runtime ConfigMap is immutable, so one
 * prepared before a controller upgrade keeps the files its Pods mounted until the Agent
 * is deployed again. Only Codex `config.toml` changed: on 2026-10-09 #508 added the
 * `[plugins._default]` table and #1995 the native `approval_policy`, and on 2026-10-10
 * `on-failure` became `on-request` there. Before selection-scoped plugin routes, a
 * nonempty selection enabled plugin features even if every plugin was disabled.
 * TODO: remove once no Codex revision prepared before these changes can still be active;
 * deploying the Agent again replaces it.
 */
export function pluginRuntimeEarlierConfigMapData(
  runtime: PluginRuntimeSpec,
): readonly Readonly<Record<string, string>>[] {
  if (runtime.kind !== "codex" || runtime.nativePlugins?.length) {
    return [];
  }
  const current = codexConfigurationToml(runtime);
  const hadSelections = Object.keys(runtime.selections).length > 0;
  const earlier = new Set([
    codexToml(runtime, nativeCodexApprovalPolicy(runtime.approvalPolicy), true, hadSelections),
    codexToml(runtime, runtime.approvalPolicy, true, hadSelections),
    codexToml(runtime, undefined, true, hadSelections),
    codexToml(runtime, undefined, false, hadSelections),
  ]);
  return [...earlier]
    .filter((config) => config !== current)
    .map((config) => configMapData(runtime, config));
}

export function pluginRuntimeEnvironment(
  runtime: PluginRuntimeSpec,
): Readonly<Record<string, string>> {
  const codexConfig = codexConfigurationToml(runtime);
  const manifest = runtimeManifest(runtime);
  const encoded = JSON.stringify({
    manifest,
    ...(codexConfig === undefined ? {} : { codexConfigurationToml: codexConfig }),
  });
  if (Buffer.byteLength(encoded, "utf8") > MAX_DOCKER_PLUGIN_RUNTIME_BYTES) {
    throw new Error("Docker plugin runtime artifacts exceed the environment delivery limit.");
  }
  return { [PLUGIN_RUNTIME_ENVIRONMENT]: encoded };
}

function runtimeManifest(
  runtime: PluginRuntimeSpec,
  nativeInput?: NativePluginInput,
): Readonly<Record<string, unknown>> {
  return {
    kind: runtime.kind,
    selections: runtime.selections,
    ...(runtime.kind === "codex" && runtime.nativePlugins?.length
      ? { nativePlugins: runtime.nativePlugins.map(({ descriptor }) => descriptor), ...nativeInput }
      : {}),
    ...(runtime.kind === "openclaw" &&
      runtime.importedReleases && {
        importedReleases: Object.fromEntries(
          Object.entries(runtime.importedReleases).map(([id, release]) => [
            id,
            { digest: release.digest },
          ]),
        ),
      }),
    ...(runtime.kind === "codex" && runtime.egressEnrollment !== undefined
      ? { egressEnrollment: runtime.egressEnrollment }
      : {}),
    ...(runtime.kind === "codex" && runtime.providerTools !== undefined
      ? { providerTools: runtime.providerTools }
      : {}),
    ...(runtime.kind === "codex" && runtime.modelEndpoint !== undefined
      ? { modelEndpoint: runtime.modelEndpoint }
      : {}),
    ...(runtime.pluginApprovers === undefined ? {} : { pluginApprovers: runtime.pluginApprovers }),
    ...(runtime.kind === "codex" && runtime.repositoryBrokerNetworkPolicy !== undefined
      ? { repositoryBrokerNetworkPolicy: runtime.repositoryBrokerNetworkPolicy }
      : {}),
    ...(runtime.kind === "codex" && runtime.publicGithubRead !== undefined
      ? { publicGithubRead: runtime.publicGithubRead }
      : {}),
  };
}
