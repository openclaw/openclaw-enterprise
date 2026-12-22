import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { bindingUsesHeader } from "@openclaw-enterprise/contracts";
import type {
  AgentRevision,
  ComputeAgentBinding,
  SandboxHarnessContext,
  SandboxHarnessWithdrawalContext,
  SandboxHarnessObservation,
  SandboxLogContext,
  SandboxNamespaceContext,
  SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  SandboxNamespacePendingError,
  SandboxNetworkPolicyConflictError,
  SandboxRevisionUnsupportedError,
} from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";
import {
  OpenShellSandboxDriver,
  namespaceRefusal,
  canonicalSandboxSpec,
  sandboxCommand,
  sandboxFixedSettingOwners,
  sandboxFixedSettings,
  runtimeProviderSetupUpdate,
  verifyRuntimeProvider,
  type WorkspaceNodeBinding,
} from "./driver.ts";
import {
  OpenShellSandboxAlreadyExistsError,
  OpenShellProviderAlreadyExistsError,
  type OpenShellGatewayClient,
  type OpenShellSandboxCreateRequest,
  type OpenShellSandboxResponse,
  type OpenShellPolicyRequest,
} from "../../../backends/openshell/gateway-client.ts";
import { openShellWorkspaceName as workspaceName } from "../../../backends/openshell/backend.ts";
import {
  ensureOpenShellWorkspace,
  removeOpenShellWorkspace,
  verifyActiveWorkspace,
  workspaceLabels,
} from "../../../backends/openshell/workspace.ts";
import { stagedCredentialPolicies } from "./staged-credential-policy.ts";
import type { openShellManagedMcpPolicies } from "./managed-mcp-policy.ts";
import {
  MANAGED_POLICY_BASELINE,
  canonicalOpenShellPolicy,
  isAgentNetworkRule,
  matchesManagedPolicyBaseline,
  openShellPolicyBaselineDigest,
  sameOpenShellPolicy,
} from "./policy.ts";
import { RUNTIME_WRAPPER_COMMAND } from "../../compute/kubernetes/runtime-entrypoints.ts";

const DATA = "/sandbox/oce";
const RUNTIME_PARENT = "/opt/oce/managed";
const RUNTIME_ROOT = `${RUNTIME_PARENT}/private`;
const BOOTSTRAP = "/opt/oce/runtime/openshell-bootstrap.cjs";
const REVISION = "openclaw.dev/revision-id";
const GIT_SCOPE = "openclaw.dev/git-scope";
const stopped = (sandbox: OpenShellSandboxResponse) =>
  sandbox.phase === "SANDBOX_PHASE_STOPPED" || sandbox.phase === 7;

function requireManagedTemplate(sandbox: OpenShellSandboxResponse): void {
  const template = asRecord(sandbox.spec?.template);
  const fields = asRecord(asRecord(template?.driver_config)?.fields);
  if (template?.resources === undefined && fields?.kubernetes !== undefined) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_RECREATION_REQUIRED",
      "Managed Sandbox still uses caller driver config for sizing. Preserve its files and recreate the Agent.",
    );
  }
}

/** OCE sets the scratch sizing of a managed Sandbox. An Installation value for it has no effect. */
const MANAGED_SCRATCH = {
  requests: { "ephemeral-storage": "256Mi" },
  limits: { "ephemeral-storage": "1Gi" },
} as const;

/** Managed Workspace implementation used by the Kubernetes Harness runtime. */
export class ManagedOpenShellSandbox extends OpenShellSandboxDriver {
  readonly workspaceStorage = "provider" as const;

  override readonly harnessHome = `${RUNTIME_ROOT}/home`;

  protected override workspaceInitializationPath(_context: SandboxHarnessContext): string {
    // The image bootstrap owns this retained directory; managed storage has no PVC mounts.
    return `${DATA}/workspace`;
  }

  override async ensureNamespace(context: SandboxNamespaceContext): Promise<void> {
    try {
      await ensureOpenShellWorkspace(
        this.gatewayClientForNamespace(context.namespace.name),
        context.namespace,
        context.signal,
      );
    } catch (error) {
      throw namespaceRefusal(error);
    }
  }

  protected override sandboxRef(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef {
    return {
      namespaceName: context.namespace.name,
      resourceName: this.agentSandboxName(context.revision.agentId),
      agentId: context.revision.agentId,
      revisionId: context.revision.id,
    };
  }

  private agentSandboxName(agentId: string): string {
    return `oc-${sha256Hex(agentId, 16)}`;
  }

  private runtimeProviderName(agentId: string): string {
    return `oce-runtime-${sha256Hex(agentId, 24)}`;
  }

  override gitRuntimeProviderName(revision: Readonly<AgentRevision>): string {
    return this.runtimeProviderName(revision.agentId);
  }

  private verifyOwner(
    sandbox: OpenShellSandboxResponse,
    namespaceId: string,
    agentId: string,
  ): void {
    if (
      sandbox.name !== this.agentSandboxName(agentId) ||
      sandbox.annotations["openclaw.dev/namespace-id"] !== namespaceId ||
      sandbox.annotations["openclaw.dev/agent-id"] !== agentId
    ) {
      throw new Error("Refusing a managed Sandbox without exact Agent ownership.");
    }
  }

  protected override harnessSpec(
    context: SandboxHarnessContext,
    runtimeProvider: string,
    providerEnvironment: ReadonlySet<string>,
    binding?: WorkspaceNodeBinding,
    mcpPolicies: ReturnType<typeof openShellManagedMcpPolicies> = [],
  ) {
    if (
      context.requirements.workspaceMounts.length !== 0 ||
      !Array.isArray(context.requirements.retainedDirectories)
    ) {
      throw new Error(
        "Managed OpenShell requires logical retained directories without PVC mounts.",
      );
    }
    const directories: string[] = [];
    const links: { path: string; target: string }[] = [];
    const environment: Record<string, string> = {};
    if (context.revision.harness.id === "openclaw") {
      // Node initializes this cache before the Harness bootstrap runs.
      environment.NODE_COMPILE_CACHE = `${RUNTIME_ROOT}/node-compile-cache`;
      environment.OPENCLAW_NODE_TRUSTED_WRITABLE_ANCESTORS = '["/sandbox"]';
    }
    for (const directory of context.requirements.retainedDirectories) {
      if (
        !/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(directory.name) ||
        !directory.path.startsWith("/home/node/")
      ) {
        throw new Error(
          "Managed OpenShell requires named retained directories beneath the Harness home.",
        );
      }
      directories.push(directory.name);
      links.push({ path: directory.path.slice(11), target: directory.name });
      if (directory.environment !== undefined) {
        if (providerEnvironment.has(directory.environment)) {
          throw new Error("Retained directory environment cannot replace a Provider credential.");
        }
        const target =
          directory.purpose === "node-state" ? `${directory.name}/state` : directory.name;
        directories.push(target);
        environment[directory.environment] = `${DATA}/${target}`;
      }
    }
    const command = [
      ...sandboxCommand(
        context.requirements.command,
        [],
        context.revision.harness.id === "openclaw",
        context.requirements.loginMode,
        context.requirements.workspaceSetup,
        context.revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined,
        binding?.inspected,
      ),
    ];
    const index = RUNTIME_WRAPPER_COMMAND.length;
    command[index] = `require(${JSON.stringify(BOOTSTRAP)}).prepareManaged(${JSON.stringify({
      root: "/sandbox",
      runtimeRoot: RUNTIME_ROOT,
      directories: [...new Set(directories)],
      links,
      native: context.revision.harness.id === "openclaw",
    })});\n${command[index]}`;
    return this.harnessSpecForLayout(
      context,
      runtimeProvider,
      providerEnvironment,
      binding,
      {
        workspacePath: `${DATA}/workspace`,
        harnessHome: this.harnessHome,
        templateLabels: {
          "openclaw.dev/namespace": context.namespace.id,
          "openclaw.dev/agent": context.revision.agentId,
        },
        environment,
        command,
        ...this.fixedLayout(),
      },
      mcpPolicies,
    );
  }

  /** The layout inputs of the settings that OpenShell cannot change on a Sandbox that exists. */
  private fixedLayout() {
    const configuredResources = this.options.kubernetes.agentResources ?? {};
    return {
      resources: {
        ...configuredResources,
        requests: { ...asRecord(configuredResources.requests), ...MANAGED_SCRATCH.requests },
        limits: { ...asRecord(configuredResources.limits), ...MANAGED_SCRATCH.limits },
      },
      suppliedResources: MANAGED_SCRATCH,
      filesystem: this.workspaceFilesystemPolicy(),
    };
  }

  /**
   * Refuses a revision when its Agent's Sandbox has a setting that only a new Sandbox can
   * change. It reads the gateway and changes nothing, so Compute can call it while the
   * previous revision still runs in that Sandbox.
   */
  async verifyRetainedHarness(
    context: SandboxNamespaceContext & Pick<SandboxHarnessContext, "revision">,
  ): Promise<void> {
    const { namespaceName, resourceName } = this.sandboxRef(context);
    const client = this.gatewayClientForNamespace(namespaceName);
    const workspace = workspaceName(context.namespace);
    const selector = { workspace, name: resourceName };
    let existing = await client.getSandbox(selector, context.signal);
    if (existing === undefined) {
      // The caller stops the serving revision after this check, and the stop cannot continue
      // without the same confirmation. Fail here, while that revision still serves.
      await this.requireVisibleWorkspace(client, context);
      existing = await client.getSandbox(selector, context.signal);
      if (existing === undefined) {
        return;
      }
    }
    this.verifyOwner(existing, context.namespace.id, context.revision.agentId);
    // No earlier revision serves from a Sandbox that this revision owns, and preparation of a
    // staged revision does not always compare it again.
    if (existing.annotations[REVISION] === context.revision.id) {
      return;
    }
    requireManagedTemplate(existing);
    // `harnessSpec` gets these settings from the same layout and the same builder.
    const desired = sandboxFixedSettings(this.options, this.fixedLayout());
    // This purpose only relaxes the read: it returns the static policy even when the stored
    // network rules no longer pass address verification.
    const current = await client.getPolicyStatus?.(
      { workspace, sandbox: existing.name },
      context.signal,
      "replace-stopped",
    );
    const refusal =
      this.settleWorkload(existing.spec, desired).refusal ??
      this.settlePolicy(
        [existing.spec?.policy, ...(current === undefined ? [] : [current.policy])],
        desired.policy,
      ).refusal;
    if (refusal !== undefined) {
      throw refusal;
    }
  }

  /**
   * The differing settings that the retained Sandbox cannot keep. It keeps a value that it has
   * for a field of `sandboxFixedSettings`, when the Installation does not set that value now.
   * Any other difference is not a changed default: a field that OCE never sends, a field with
   * one supported value, or a setting that the Sandbox does not have.
   */
  private refusedSettings(differing: readonly SettingDifference[]): string[] {
    const owners = Object.entries(sandboxFixedSettingOwners(this.options, this.fixedLayout()));
    return differing
      .filter(({ name, absent }) => {
        const installation = owners.find(([field]) => within(name, field))?.[1];
        return (
          installation === undefined ||
          installation === "fixed" ||
          absent ||
          installation.some((owner) => within(name, owner) || within(owner, name))
        );
      })
      .map(({ name }) => name);
  }

  /**
   * Settles the workload settings that only a new Sandbox can change. The Sandbox keeps a
   * differing setting that the Installation does not set: the result is the request with the
   * retained value. Any other difference is a refusal.
   */
  private settleWorkload(
    retained: OpenShellSandboxResponse["spec"],
    requested: Readonly<Record<string, unknown>>,
  ): RetainedSettlement {
    const differing = workloadDifferences(retained, requested);
    const refused = this.refusedSettings(differing);
    const value =
      refused.length === 0
        ? withRetainedWorkload(
            requested,
            retained,
            differing.map(({ name }) => name),
          )
        : requested;
    return refused.length === 0 &&
      isDeepStrictEqual(immutableWorkload(retained), immutableWorkload(value))
      ? { value }
      : {
          value: requested,
          refusal: retainedSettingsRefusal(
            "SANDBOX_WORKLOAD_IMMUTABLE",
            refused.length === 0 ? differing.map(({ name }) => name) : refused,
          ),
        };
  }

  /**
   * The names of the kept filesystem settings that this Sandbox cannot keep. It keeps only the
   * two path lists, and only when they hold the paths that the Driver's workload needs.
   */
  private refusedFilesystem(retained: unknown, kept: readonly string[]): string[] {
    const filesystem = asRecord(
      asRecord(canonicalOpenShellPolicy(fixedPolicy(retained)))?.filesystem,
    );
    const needed = this.workspaceFilesystemPolicy({
      ...this.options,
      policy: { ...this.options.policy, filesystem: {} },
    });
    const lacks = (list: "read_only" | "read_write") => {
      const paths = filesystem?.[list];
      return !Array.isArray(paths) || needed[list].some((path) => !paths.includes(path));
    };
    return [
      ...kept.filter(
        (name) =>
          within(name, "policy.filesystem") &&
          !within(name, "policy.filesystem.read_only") &&
          !within(name, "policy.filesystem.read_write"),
      ),
      ...(["read_only", "read_write"] as const)
        .filter(lacks)
        .map((list) => `policy.filesystem.${list}`),
    ];
  }

  /**
   * Settles the static policy in the same way. `retained` holds the policy stored at creation
   * and, when read, the current one. Both must agree on each setting that the Sandbox keeps.
   */
  private settlePolicy(retained: readonly unknown[], requested: unknown): RetainedSettlement {
    const policy = asRecord(requested) ?? {};
    const differences = (kept: unknown, other: unknown) =>
      settingDifferences(
        plainSetting(canonicalOpenShellPolicy(fixedPolicy(kept))),
        plainSetting(canonicalOpenShellPolicy(fixedPolicy(other))),
        "policy",
      );
    const names = (values: readonly SettingDifference[]) => [
      ...new Set(values.map(({ name }) => name)),
    ];
    const differing = retained.flatMap((kept) => differences(kept, policy));
    const refused = this.refusedSettings(differing);
    const kept = names(differing);
    if (refused.length === 0 && kept.some((name) => within(name, "policy.filesystem"))) {
      refused.push(...retained.flatMap((value) => this.refusedFilesystem(value, kept)));
    }
    if (refused.length > 0) {
      return {
        value: policy,
        refusal: retainedSettingsRefusal("SANDBOX_POLICY_IMMUTABLE", [...new Set(refused)]),
      };
    }
    const value = withRetainedPolicy(policy, retained[0], names(differences(retained[0], policy)));
    // The policy stored at creation and the current policy must not differ in a kept setting.
    const drift = retained.flatMap((other) => differences(retained[0], other));
    return retained.every((other) => sameOpenShellPolicy(fixedPolicy(other), fixedPolicy(value)))
      ? { value }
      : {
          value: policy,
          refusal: retainedSettingsRefusal(
            "SANDBOX_POLICY_IMMUTABLE",
            names(drift.length === 0 ? differing : drift),
          ),
        };
  }

  /**
   * Settles the workload and the static policy for a request. It reads the current policy only
   * when the policy stored at creation differs from the request.
   */
  private async settleRetainedSettings(
    client: OpenShellGatewayClient,
    context: SandboxHarnessContext,
    existing: OpenShellSandboxResponse,
    requested: Readonly<Record<string, unknown>>,
  ): Promise<RetainedSettlement> {
    const workload = this.settleWorkload(existing.spec, requested);
    const stored = existing.spec?.policy;
    if (
      workload.refusal !== undefined ||
      sameOpenShellPolicy(fixedPolicy(stored), fixedPolicy(requested.policy))
    ) {
      return workload;
    }
    const current = await client.getPolicyStatus?.(
      { workspace: workspaceName(context.namespace), sandbox: existing.name },
      context.signal,
      "replace-stopped",
    );
    const policy = this.settlePolicy(
      [stored, ...(current === undefined ? [] : [current.policy])],
      requested.policy,
    );
    return policy.refusal === undefined
      ? { value: { ...workload.value, policy: policy.value } }
      : { value: requested, refusal: policy.refusal };
  }

  protected override workspaceFilesystemPolicy(options = this.options) {
    const filesystem = this.harnessFilesystemPolicy(`${DATA}/workspace`, [], options);
    return {
      ...filesystem,
      read_only: [
        ...filesystem.read_only.filter((path) => !path.startsWith("/sandbox/")),
        BOOTSTRAP,
      ],
      read_write: [
        ...filesystem.read_write.filter((path) => !path.startsWith("/sandbox/")),
        "/sandbox",
        RUNTIME_PARENT,
      ],
    };
  }

  protected override async ensureRuntimeProvider(
    client: OpenShellGatewayClient,
    workspace: string,
    context: SandboxHarnessContext,
    profileId: string,
    config: Readonly<Record<string, string>>,
    credentials: Readonly<Record<string, string>>,
    credentialExpirationTimes: Readonly<Record<string, string>>,
  ) {
    const name = this.runtimeProviderName(context.revision.agentId);
    const labels = {
      ...workspaceLabels(context.namespace),
      "openclaw.dev/agent-id": context.revision.agentId,
    };
    const desired = { ...config, oce_revision_id: context.revision.id };
    let provider = await client.getProvider(workspace, name, context.signal);
    if (provider === undefined) {
      try {
        const created = await client.createProvider(
          {
            workspace,
            name,
            type: profileId,
            labels,
            config: desired,
            credentials,
            credentialExpirationTimes,
          },
          context.signal,
        );
        verifyRuntimeProvider(created, name, profileId, labels, desired);
        return { name, created: true };
      } catch (error) {
        if (!(error instanceof OpenShellProviderAlreadyExistsError)) {
          throw error;
        }
        provider = await client.getProvider(workspace, name, context.signal);
      }
    }
    if (provider === undefined) {
      throw new Error("Managed runtime Provider disappeared during creation.");
    }
    if (provider.config.oce_revision_id === context.revision.id) {
      const renewal = runtimeProviderSetupUpdate(provider, name, profileId, labels, desired);
      if (renewal !== undefined) {
        const updated = await client.updateProviderConfig(
          workspace,
          name,
          renewal,
          provider.resourceVersion,
          context.signal,
        );
        verifyRuntimeProvider(updated, name, profileId, labels, desired);
      }
      return { name, created: false };
    }
    verifyRuntimeProvider(provider, name, profileId, labels);
    const sandbox = await client.getSandbox(
      { workspace, name: this.agentSandboxName(context.revision.agentId) },
      context.signal,
    );
    if (sandbox !== undefined) {
      this.verifyOwner(sandbox, context.namespace.id, context.revision.agentId);
      requireManagedTemplate(sandbox);
      if (!stopped(sandbox)) {
        throw new Error("Stop the managed Sandbox before replacing runtime material.");
      }
    }
    // UpdateProvider treats an empty value as deletion, so it cannot create or
    // replace a desired empty field. Existing empty fields can remain untouched.
    if (
      Object.entries(desired).some(([key, value]) => value === "" && provider.config[key] !== "")
    ) {
      throw new Error(
        "Managed runtime Provider cannot set an empty config value during replacement.",
      );
    }
    // Credentials are write-only. A retry installs the same exact revision material
    // while stopped, then publishes its revision in the CAS-protected config.
    await client.updateProviderCredentials(
      workspace,
      name,
      credentials,
      context.signal,
      credentialExpirationTimes,
    );
    const refreshed = await client.getProvider(workspace, name, context.signal);
    if (refreshed === undefined || refreshed.id !== provider.id) {
      throw new Error("Managed runtime Provider changed while replacing credentials.");
    }
    verifyRuntimeProvider(refreshed, name, profileId, labels, provider.config);
    await client.updateProviderConfig(
      workspace,
      name,
      // Omit unchanged empty fields (such as node_ca_pem without TLS); send
      // deletion markers only for keys absent from the successor's config.
      Object.fromEntries([
        ...Object.entries(desired).filter(([key, value]) => provider.config[key] !== value),
        ...Object.keys(provider.config)
          .filter((key) => !Object.hasOwn(desired, key))
          .map((key) => [key, ""]),
      ]),
      refreshed.resourceVersion,
      context.signal,
    );
    const updated = await client.getProvider(workspace, name, context.signal);
    if (updated === undefined || updated.id !== provider.id) {
      throw new Error("Managed runtime Provider changed while replacing config.");
    }
    verifyRuntimeProvider(updated, name, profileId, labels, desired);
    return { name, created: false };
  }

  protected override gitScopeAnnotations(
    revision: Readonly<AgentRevision>,
  ): Record<string, string> {
    const git = revision.repositoryCredentials;
    return git
      ? {
          [GIT_SCOPE]: sha256Hex(
            JSON.stringify({ driver: git.driver, bindings: git.bindings }),
            64,
          ),
        }
      : {};
  }

  protected override async reconcileHarness(
    context: SandboxHarnessContext,
    sandbox: SandboxResourceRef,
    desired: Omit<OpenShellSandboxCreateRequest, "requestId">,
  ): Promise<SandboxResourceRef> {
    const client = this.gatewayClientForNamespace(context.namespace.name);
    const selector = { workspace: workspaceName(context.namespace), name: sandbox.resourceName };
    let existing = await client.getSandbox(selector, context.signal);
    let created = false;
    if (existing === undefined) {
      try {
        await client.createSandbox(
          { ...withManagedPolicyBaseline(desired), requestId: randomUUID() },
          context.signal,
        );
        created = true;
      } catch (error) {
        if (!(error instanceof OpenShellSandboxAlreadyExistsError)) {
          throw error;
        }
      }
      existing = await client.getSandbox(selector, context.signal);
    }
    if (existing === undefined) {
      throw new Error("Managed Sandbox disappeared after creation.");
    }
    this.verifyOwner(existing, context.namespace.id, context.revision.agentId);
    requireManagedTemplate(existing);
    // A Sandbox that this call created has no earlier value to keep: it must equal the request.
    const settled = created
      ? exactWorkload(existing.spec, desired.spec)
      : await this.settleRetainedSettings(client, context, existing, desired.spec);
    const create = withManagedPolicyBaseline({ ...desired, spec: settled.value });
    const matches = (value: OpenShellSandboxResponse) =>
      isDeepStrictEqual(comparableWorkload(value.spec), comparableWorkload(create.spec)) &&
      value.workspace === create.workspace &&
      isDeepStrictEqual(userMetadata(value.labels), create.labels) &&
      isDeepStrictEqual(userMetadata(value.annotations), create.annotations);
    if (!matches(existing)) {
      if (!stopped(existing)) {
        throw new Error("Stop the previous managed workload before updating its Sandbox.");
      }
      if (settled.refusal !== undefined) {
        throw settled.refusal;
      }
      if (client.updateSandbox === undefined || existing.resourceVersion === undefined) {
        throw new Error(
          "Managed Compute requires SandboxUpdates.UpdateSandbox and a resource version.",
        );
      }
    }
    if (!isDeepStrictEqual(providerNames(existing.spec), providerNames(create.spec))) {
      // Old rules can depend on removed Providers or conflict with new credential
      // scopes. Clear base network rules while stopped before changing membership.
      // Retries derive the remaining work from stored policy and attachments.
      const transition = {
        ...create.spec,
        policy: {
          ...asRecord(create.spec.policy),
          network_policies: {},
        },
      };
      existing = await this.reconcilePolicy(client, context, existing, transition);
      existing = await this.reconcileProviders(client, context, existing, transition);
    }
    existing = await this.reconcilePolicy(client, context, existing, create.spec);
    if (!matches(existing)) {
      const sandboxId = existing.id;
      const baselinePolicy = existing.spec?.policy;
      if (existing.resourceVersion === undefined) {
        throw new Error("Managed workload update requires a Sandbox resource version.");
      }
      await client.updateSandbox!(
        { ...create, requestId: randomUUID(), expectedResourceVersion: existing.resourceVersion },
        context.signal,
      );
      existing = await client.getSandbox(selector, context.signal);
      // Older protobuf servers may silently ignore added fields. Never start an
      // image-only update with the previous revision's command or environment.
      if (
        existing === undefined ||
        existing.id !== sandboxId ||
        !matches(existing) ||
        !sameOpenShellPolicy(existing.spec?.policy, baselinePolicy)
      ) {
        throw new Error(
          "OpenShell did not store the exact requested workload update; the Sandbox remains stopped.",
        );
      }
      const policy = await client.getPolicyStatus!(
        { workspace: selector.workspace, sandbox: selector.name },
        context.signal,
      );
      if (!sameOpenShellPolicy(policy.policy, create.spec.policy)) {
        throw new Error("OpenShell policy readback differs; the Sandbox will not start.");
      }
    }
    if (
      !stopped(existing) &&
      ![
        "SANDBOX_PHASE_PENDING",
        "SANDBOX_PHASE_PROVISIONING",
        "SANDBOX_PHASE_STARTING",
        "SANDBOX_PHASE_READY",
        0,
        1,
        2,
        8,
      ].includes(existing.phase ?? "")
    ) {
      throw new Error("Managed Sandbox is not startable; inspect its OpenShell lifecycle state.");
    }
    if (context.revision.harness.id === "openclaw" && context.workspaceNodeEnrolled === true) {
      await this.withdrawNativeExposure(client, selector.workspace, selector.name, context.signal);
    } else if (create.serviceExposures.length > 0) {
      let service = await client.getService(selector.workspace, selector.name, "", context.signal);
      if (service === undefined && context.revision.harness.id === "openclaw") {
        // The previous revision withdrew this route after enrollment. A stable
        // Sandbox needs it again to report failures before its successor enrolls.
        if (client.exposeService === undefined) {
          throw new Error("Managed OpenClaw requires ExposeService for startup diagnostics.");
        }
        await client.exposeService(
          {
            workspace: selector.workspace,
            sandbox: selector.name,
            service: "",
            targetPort: create.serviceExposures[0]!.targetPort,
            authorizationMode: "bearer_passthrough",
          },
          context.signal,
        );
        service = await client.getService(selector.workspace, selector.name, "", context.signal);
      }
      if (
        service === undefined ||
        service.targetPort !== create.serviceExposures[0]!.targetPort ||
        !["SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH", 2].includes(service.authorizationMode)
      ) {
        throw new Error("Managed Sandbox has no exact authenticated Harness service.");
      }
    }
    if (stopped(existing)) {
      if (client.startSandbox === undefined) {
        throw new Error("Managed Compute requires StartSandbox.");
      }
      await client.startSandbox(selector, context.signal);
    }
    return sandbox;
  }

  private async reconcileProviders(
    client: OpenShellGatewayClient,
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
    existing: OpenShellSandboxResponse,
    desired: NonNullable<OpenShellSandboxResponse["spec"]>,
  ): Promise<OpenShellSandboxResponse> {
    const current = providerNames(existing.spec);
    const wanted = providerNames(desired);
    const workspace = workspaceName(context.namespace);
    if (client.getPolicyStatus === undefined) {
      throw new Error("Managed replacement requires current Sandbox policy observation.");
    }
    // Verify the intermediate policy before touching attachments, including on retry.
    const policy = await client.getPolicyStatus(
      { workspace, sandbox: existing.name },
      context.signal,
    );
    if (!sameOpenShellPolicy(policy.policy, desired.policy)) {
      throw new Error("Provider replacement requires the verified intermediate Sandbox policy.");
    }
    if (isDeepStrictEqual(current, wanted)) {
      return existing;
    }
    if (!existing.id || existing.workspace !== workspace) {
      throw new Error("Provider replacement requires the exact Sandbox identity and Workspace.");
    }
    if (!stopped(existing)) {
      throw new Error("Stop the previous managed workload before replacing its Providers.");
    }
    const removals = current.filter((name) => !wanted.includes(name));
    const additions = wanted.filter((name) => !current.includes(name));
    let observed = existing;
    // Remove first: replacement credential sources can supply the same environment key.
    for (const [operation, names] of [
      ["detach", removals],
      ["attach", additions],
    ] as const) {
      for (const name of names) {
        if (!observed.resourceVersion) {
          throw new Error("Provider replacement requires a Sandbox resource version.");
        }
        const conditional = {
          expectedResourceVersion: observed.resourceVersion,
          requestId: randomUUID(),
        };
        const before = providerNames(observed.spec);
        const expected =
          operation === "detach"
            ? before.filter((value) => value !== name)
            : [...before, name].sort();
        if (operation === "detach") {
          await client.detachSandboxProvider(
            workspace,
            existing.name,
            name,
            context.signal,
            conditional,
          );
        } else {
          await client.attachSandboxProvider(
            workspace,
            existing.name,
            name,
            context.signal,
            conditional,
          );
        }
        const next = await client.getSandbox({ workspace, name: existing.name }, context.signal);
        if (
          next === undefined ||
          next.resourceVersion === undefined ||
          next.id !== existing.id ||
          next.workspace !== workspace ||
          !stopped(next) ||
          !isDeepStrictEqual(next.annotations, existing.annotations) ||
          !isDeepStrictEqual(next.labels, existing.labels) ||
          !sameOpenShellPolicy(next.spec?.policy, existing.spec?.policy) ||
          !isDeepStrictEqual(
            comparableWorkload(next.spec),
            comparableWorkload({ ...existing.spec, providers: expected }),
          )
        ) {
          throw new Error(
            "OpenShell Provider attachment readback differs; the Sandbox will not start.",
          );
        }
        observed = next;
      }
    }
    return observed;
  }

  private async reconcilePolicy(
    client: OpenShellGatewayClient,
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
    existing: OpenShellSandboxResponse,
    desired: NonNullable<OpenShellSandboxResponse["spec"]>,
  ): Promise<OpenShellSandboxResponse> {
    const request = { workspace: workspaceName(context.namespace), sandbox: existing.name };
    const desiredPolicy = asRecord(desired.policy);
    if (desiredPolicy === undefined) {
      throw new Error("Managed Sandbox requires a complete policy.");
    }
    if (client.getPolicyStatus === undefined) {
      throw new Error("Managed replacement requires current Sandbox policy observation.");
    }
    const replacing = stopped(existing) && existing.annotations[REVISION] !== context.revision.id;
    const current = await client.getPolicyStatus(
      request,
      context.signal,
      replacing ? "replace-stopped" : undefined,
    );
    const { refusal } = this.settlePolicy([existing.spec?.policy, current.policy], desiredPolicy);
    if (refusal !== undefined) {
      throw refusal;
    }
    if (!current.requiresReplacement && sameOpenShellPolicy(current.policy, desired.policy)) {
      return existing;
    }
    if (!stopped(existing)) {
      throw new Error("Stop the previous managed workload before updating its Sandbox policy.");
    }
    if (client.updatePolicy === undefined || existing.resourceVersion === undefined) {
      throw new Error("Managed policy replacement requires UpdateConfig and a resource version.");
    }
    await client.updatePolicy(
      {
        ...request,
        policy: desiredPolicy,
        expectedResourceVersion: existing.resourceVersion,
        requestId: randomUUID(),
      },
      context.signal,
    );
    const observed = await client.getSandbox(
      { workspace: request.workspace, name: existing.name },
      context.signal,
    );
    const policy = await client.getPolicyStatus(request, context.signal);
    if (
      observed === undefined ||
      observed.resourceVersion === undefined ||
      observed.id !== existing.id ||
      observed.workspace !== existing.workspace ||
      !stopped(observed) ||
      !isDeepStrictEqual(observed.labels, existing.labels) ||
      !isDeepStrictEqual(observed.annotations, existing.annotations) ||
      !isDeepStrictEqual(
        canonicalSandboxSpec(observed.spec),
        canonicalSandboxSpec(existing.spec),
      ) ||
      !sameOpenShellPolicy(policy.policy, desired.policy)
    ) {
      throw new Error("OpenShell policy readback differs; the Sandbox will not start.");
    }
    return observed;
  }

  protected override async networkPolicyBaseline(
    client: OpenShellGatewayClient,
    request: OpenShellPolicyRequest,
    sandbox: OpenShellSandboxResponse,
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
    operation?: "withdraw",
  ): Promise<Readonly<Record<string, unknown>>> {
    if (client.getPolicyStatus === undefined) {
      throw new Error("Managed Sandbox requires current policy observation.");
    }
    const { policy } = await client.getPolicyStatus(request, signal);
    const deployment = revision.credentialDeployment;
    const staged = revision.sandboxDriverId === this.id && deployment !== undefined;
    const stagedRepository =
      staged &&
      deployment.bindings.some(
        (binding) =>
          binding.consumer.kind === "repository" &&
          bindingUsesHeader(binding, "authorization") &&
          binding.sourceRef.namespaceId === revision.namespaceId,
      );
    // Reconstruct the same idle policy that reconcileHarness recorded. Generated
    // HTTP rules can include a fixed, credential-free repository metadata GET.
    const baseline =
      stagedRepository && revision.sandboxPolicy
        ? this.stagedPolicyForAttachments(revision, sandbox, policy, revision.sandboxPolicy)!.idle
        : policy;
    if (matchesManagedPolicyBaseline(sandbox, baseline)) {
      return policy;
    }

    // Check the fixed rules against the creation digest. A fixed rule can share
    // the generated prefix. For withdrawal, the reducer checks the full contents
    // of each attachment separately, including reads from earlier revisions.
    if (staged && !stagedRepository && revision.sandboxPolicy) {
      // Provider detach can precede observation of the reduced policy. Identify
      // generated rules from the revision, then check attachments separately.
      const compiled = stagedCredentialPolicies(
        policy,
        revision,
        revision.sandboxPolicy,
        undefined,
        this.nativeSourceOwner,
      );
      const fixed = { ...asRecord(policy.network_policies) };
      for (const [name, rule] of Object.entries(compiled.admitted.network_policies)) {
        if (
          !Object.hasOwn(compiled.idle.network_policies, name) &&
          (operation === "withdraw" || sameOpenShellPolicy(fixed[name], rule))
        ) {
          delete fixed[name];
        }
      }
      // Creation digests include the residual ports of narrowed grants. Restore
      // their original shape for this comparison only, never for a policy write.
      for (const [name, rule] of Object.entries(fixed)) {
        if (
          !Object.hasOwn(revision.sandboxPolicy.defaults, name) &&
          isAgentNetworkRule(name, rule)
        ) {
          delete fixed[name];
        }
      }
      if (
        matchesManagedPolicyBaseline(sandbox, {
          ...policy,
          network_policies: { ...compiled.ordinary, ...fixed },
        })
      ) {
        // Activation and withdrawal still verify the full live policy.
        return policy;
      }
    }
    throw new SandboxNetworkPolicyConflictError(
      "Live Sandbox policy differs from its admitted baseline.",
    );
  }

  override async observeHarness(context: SandboxLogContext): Promise<SandboxHarnessObservation> {
    const observation = await super.observeHarness(context);
    if (observation.state !== "running") {
      return observation;
    }
    const client = this.gatewayClientForNamespace(context.namespace.name);
    if (client.getPolicyStatus === undefined) {
      throw new Error("Managed Sandbox requires policy activation observation.");
    }
    const policy = await client.getPolicyStatus(
      {
        workspace: workspaceName(context.namespace),
        sandbox: this.agentSandboxName(context.revision.agentId),
      },
      context.signal,
    );
    if (policy.state === "POLICY_STATUS_FAILED" || policy.state === "POLICY_STATUS_SUPERSEDED") {
      throw new Error("OpenShell did not activate the latest Sandbox policy.");
    }
    // A stored update is not proof that the restarted supervisor has loaded it.
    return policy.state === "POLICY_STATUS_LOADED" && policy.activeVersion === policy.version
      ? observation
      : { state: "starting" };
  }

  override async withdrawHarnessExposure(context: SandboxHarnessWithdrawalContext): Promise<void> {
    const sandbox = await this.gatewayClientForNamespace(context.namespace.name).getSandbox(
      {
        workspace: workspaceName(context.namespace),
        name: this.agentSandboxName(context.revision.agentId),
      },
      context.signal,
    );
    if (sandbox === undefined) {
      return;
    }
    this.verifyOwner(sandbox, context.namespace.id, context.revision.agentId);
    if (sandbox.annotations[REVISION] !== context.revision.id) {
      return;
    }
    await super.withdrawHarnessExposure(context);
  }

  /**
   * A Sandbox in a Workspace that the gateway hides from the controller also reads NOT_FOUND.
   * A missing Sandbox is thus known only when the owned, active Workspace is visible.
   */
  private async requireVisibleWorkspace(
    client: OpenShellGatewayClient,
    context: SandboxNamespaceContext,
  ): Promise<void> {
    const owner = await client.getWorkspace(workspaceName(context.namespace), context.signal);
    if (owner === undefined) {
      throw new Error("Cannot confirm managed Sandbox absence.");
    }
    verifyActiveWorkspace(owner, context.namespace);
  }

  private async cleanupWorkspace(context: SandboxNamespaceContext): Promise<void> {
    const client = this.gatewayClientForNamespace(context.namespace.name);
    const removed = await removeOpenShellWorkspace(client, context.namespace, context.signal, {
      beforeDelete: async (name) => {
        for (const profile of ["oce-codex-runtime", "oce-openclaw-runtime"]) {
          await this.deleteRuntimeProfileIfUnused(client, name, profile, context.signal);
        }
      },
    });
    if (!removed) {
      throw new SandboxNamespacePendingError();
    }
  }

  override async cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void> {
    if (context.revision === undefined) {
      try {
        await this.cleanupWorkspace(context);
      } catch (error) {
        throw namespaceRefusal(error);
      }
      return;
    }
    const client = this.gatewayClientForNamespace(context.namespace.name);
    const workspace = workspaceName(context.namespace);
    const revision = context.revision;
    if (revision.namespaceId !== context.namespace.id || revision.sandboxDriverId !== this.id) {
      throw new Error("Refusing managed cleanup outside its Namespace and Sandbox Driver.");
    }
    const selector = { workspace, name: this.agentSandboxName(revision.agentId) };
    const current = await client.getSandbox(selector, context.signal);
    if (current === undefined) {
      await this.requireVisibleWorkspace(client, context);
      if ((await client.getSandbox(selector, context.signal)) !== undefined) {
        throw new Error("Managed Sandbox appeared during stop; retry reconciliation.");
      }
      return;
    }
    this.verifyOwner(current, context.namespace.id, revision.agentId);
    if (current.annotations[REVISION] !== revision.id || stopped(current)) {
      return;
    }
    if (client.stopSandbox === undefined) {
      throw new Error("Managed Compute requires StopSandbox.");
    }
    // Replacement awaits predecessor stop; OpenShell serializes admitted lifecycle calls.
    // See docs/flows/openshell-managed-workload.md#stop-and-replacement-ordering.
    await client.stopSandbox(selector, context.signal);
    const observed = await client.getSandbox(selector, context.signal);
    if (
      observed === undefined ||
      !stopped(observed) ||
      observed.annotations[REVISION] !== revision.id
    ) {
      throw new Error("Managed Sandbox stop is not yet confirmed for the requested revision.");
    }
    this.verifyOwner(observed, context.namespace.id, revision.agentId);
  }

  async deleteAgent(binding: ComputeAgentBinding, signal: AbortSignal): Promise<void> {
    if (binding.agent.namespaceId !== binding.namespace.id) {
      throw new Error("Invalid Agent cleanup binding.");
    }
    const client = this.gatewayClientForNamespace(binding.namespace.name);
    const workspace = workspaceName(binding.namespace);
    const owner = await client.getWorkspace(workspace, signal);
    if (owner === undefined) {
      throw new Error("Cannot confirm managed Workspace ownership for Agent deletion.");
    }
    verifyActiveWorkspace(owner, binding.namespace);
    const selector = { workspace, name: this.agentSandboxName(binding.agent.id) };
    const current = await client.getSandbox(selector, signal);
    if (current !== undefined) {
      this.verifyOwner(current, binding.namespace.id, binding.agent.id);
      await client.deleteSandbox(selector, signal);
    }
    if ((await client.getSandbox(selector, signal)) !== undefined) {
      throw new Error("Managed Sandbox deletion is incomplete.");
    }
    const name = this.runtimeProviderName(binding.agent.id);
    const provider = await client.getProvider(workspace, name, signal);
    if (provider !== undefined) {
      const labels = {
        ...workspaceLabels(binding.namespace),
        "openclaw.dev/agent-id": binding.agent.id,
      };
      if (!isDeepStrictEqual(provider.labels, labels)) {
        throw new Error("Refusing unowned runtime Provider deletion.");
      }
      await client.deleteProvider(workspace, name, signal);
    }
  }
}

function immutableWorkload(spec: OpenShellSandboxResponse["spec"]) {
  const value = asRecord(canonicalSandboxSpec(spec));
  if (value === undefined) {
    return undefined;
  }
  const {
    command: _command,
    environment: _environment,
    providers: _providers,
    policy: _policy,
    template,
    ...rest
  } = value;
  const { image: _image, labels: _labels, ...immutableTemplate } = asRecord(template) ?? {};
  return { ...rest, template: immutableTemplate };
}

/** The request value to use, and the refusal when the Sandbox cannot keep a differing setting. */
interface RetainedSettlement {
  readonly value: Readonly<Record<string, unknown>>;
  readonly refusal?: SandboxRevisionUnsupportedError;
}

/** A setting whose values differ. `absent`: the retained Sandbox has no value for it. */
interface SettingDifference {
  readonly name: string;
  readonly absent: boolean;
}

const RETAINED_REFUSALS = {
  SANDBOX_WORKLOAD_IMMUTABLE:
    "OpenShell workload update cannot change resources or other immutable Sandbox settings.",
  SANDBOX_POLICY_IMMUTABLE:
    "Managed replacement cannot change static policy or middleware bindings.",
} as const;
// The Worker logs a Compute failure message of at most this length.
const REFUSAL_MESSAGE_LENGTH = 256;

/** The names are Driver-owned setting paths. The message never holds a setting's value. */
function retainedSettingsRefusal(
  code: keyof typeof RETAINED_REFUSALS,
  settings: readonly string[],
): SandboxRevisionUnsupportedError {
  const named = settings.filter((setting) => /^[A-Za-z0-9_./-]{1,64}$/u.test(setting));
  const message = (shown: number) => {
    const more = settings.length - shown;
    const list = [...named.slice(0, shown), ...(more > 0 ? [`${more} more`] : [])].join(", ");
    return `${RETAINED_REFUSALS[code]} Differing settings: ${list}.`;
  };
  const shown = [3, 2, 1].find(
    (count) => count <= named.length && message(count).length <= REFUSAL_MESSAGE_LENGTH,
  );
  return new SandboxRevisionUnsupportedError(
    code,
    shown === undefined ? RETAINED_REFUSALS[code] : message(shown),
  );
}

function within(setting: string, owner: string): boolean {
  return setting === owner || setting.startsWith(`${owner}.`);
}

const PROTOBUF_VALUE_WRAPPERS = new Set([
  "fields",
  "structValue",
  "stringValue",
  "numberValue",
  "boolValue",
]);

/** A setting value without its protobuf Struct and Value wrappers, so its name reads plainly. */
function plainSetting(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(plainSetting);
  }
  const record = asRecord(value);
  if (record === undefined) {
    return value;
  }
  const keys = Object.keys(record);
  const [only] = keys;
  if (keys.length === 1 && only !== undefined && PROTOBUF_VALUE_WRAPPERS.has(only)) {
    return plainSetting(record[only]);
  }
  return Object.fromEntries(keys.map((key) => [key, plainSetting(record[key])]));
}

/** The settings whose values differ. A list is one setting. */
function settingDifferences(
  retained: unknown,
  requested: unknown,
  name: string,
): SettingDifference[] {
  const left = retained === undefined ? {} : asRecord(retained);
  const right = requested === undefined ? {} : asRecord(requested);
  if (left === undefined || right === undefined) {
    return isDeepStrictEqual(retained, requested) ? [] : [{ name, absent: retained === undefined }];
  }
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .sort()
    .flatMap((key) =>
      settingDifferences(left[key], right[key], name === "" ? key : `${name}.${key}`),
    );
}

function workloadDifferences(
  retained: OpenShellSandboxResponse["spec"],
  requested: Readonly<Record<string, unknown>>,
): SettingDifference[] {
  return settingDifferences(
    plainSetting(immutableWorkload(retained)),
    plainSetting(immutableWorkload(requested)),
    "",
  );
}

/** The comparison for a Sandbox with no earlier value to keep. */
function exactWorkload(
  stored: OpenShellSandboxResponse["spec"],
  requested: Readonly<Record<string, unknown>>,
): RetainedSettlement {
  return isDeepStrictEqual(immutableWorkload(stored), immutableWorkload(requested))
    ? { value: requested }
    : {
        value: requested,
        refusal: retainedSettingsRefusal(
          "SANDBOX_WORKLOAD_IMMUTABLE",
          workloadDifferences(stored, requested).map(({ name }) => name),
        ),
      };
}

function retainedEntry(
  target: Record<string, unknown>,
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): void {
  if (source?.[key] === undefined) {
    delete target[key];
  } else {
    target[key] = source[key];
  }
}

/** The request with the retained value of each named setting, taken whole at its owning field. */
function withRetainedWorkload(
  requested: Readonly<Record<string, unknown>>,
  retained: OpenShellSandboxResponse["spec"],
  settings: readonly string[],
): Readonly<Record<string, unknown>> {
  if (settings.length === 0) {
    return requested;
  }
  const spec = { ...requested };
  const template = { ...asRecord(requested.template) };
  for (const setting of settings) {
    const [field, templateField] = setting.split(".");
    if (field === "template" && templateField !== undefined) {
      retainedEntry(template, asRecord(retained?.template), templateField);
    } else if (field !== undefined) {
      retainedEntry(spec, retained, field);
    }
  }
  return { ...spec, template };
}

function withRetainedPolicy(
  requested: Readonly<Record<string, unknown>>,
  retained: unknown,
  settings: readonly string[],
): Readonly<Record<string, unknown>> {
  if (settings.length === 0) {
    return requested;
  }
  const policy = { ...requested };
  for (const setting of settings) {
    const field = setting.split(".")[1];
    if (field !== undefined) {
      retainedEntry(policy, asRecord(retained), field);
    }
  }
  return policy;
}

function providerNames(spec: OpenShellSandboxResponse["spec"]): string[] {
  const names = spec?.providers;
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || !name)) {
    throw new Error("Managed Sandbox has an invalid Provider list.");
  }
  if (new Set(names).size !== names.length) {
    throw new Error("Managed Sandbox has duplicate Provider attachments.");
  }
  return [...names].sort();
}

function comparableWorkload(spec: OpenShellSandboxResponse["spec"]) {
  const { policy: _policy, ...workload } = spec ?? {};
  return canonicalSandboxSpec({ ...workload, providers: providerNames(spec) });
}

function withManagedPolicyBaseline(
  request: Omit<OpenShellSandboxCreateRequest, "requestId">,
): Omit<OpenShellSandboxCreateRequest, "requestId"> {
  const policy = asRecord(request.spec.policy);
  if (policy === undefined) {
    throw new Error("Managed Sandbox requires a complete policy.");
  }
  return {
    ...request,
    annotations: {
      ...request.annotations,
      [MANAGED_POLICY_BASELINE]: openShellPolicyBaselineDigest(policy),
    },
  };
}

function fixedPolicy(policy: unknown) {
  const { network_policies: _network, ...fixed } = asRecord(policy) ?? {};
  return fixed;
}

function userMetadata(values: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => {
      const domain = key.split("/")[0]!;
      return (
        domain !== "openshell.ai" &&
        !domain.endsWith(".openshell.ai") &&
        domain !== "agents.x-k8s.io" &&
        !domain.endsWith(".agents.x-k8s.io")
      );
    }),
  );
}
