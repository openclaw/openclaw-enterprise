import { metadataPaths, metadataAllowed, metadataDenied } from "../fixtures/github-metadata.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { managedBoxSelection, selection as boxSelection } from "../fixtures/strands-box.ts";
import { openShellAdmissionSandbox } from "../integration/sandbox-driver-installation-fixture.ts";
import {
  admitGitHubRepositoryCredentials,
  githubRepositorySourceCeiling,
  prepareGitHubRepositorySource,
  resolveGitHubRepositorySourceBinding,
  stagedRepositoryAccessApproved,
  stagedRepositoryRequestsApproved,
} from "../../apps/controller/src/composition/github-repository-admission.ts";
import { defaultDeploymentSandboxPolicy } from "../../packages/occ/src/sandbox-policy-admission.ts";
import {
  injectionRequestMatch,
  sandboxDeploymentNetworkRequests,
} from "../../packages/contracts/src/index.ts";
import { OpenShellSandboxConfigurationFailure } from "../../apps/controller/src/drivers/sandbox/openshell/errors.ts";
import { githubActionsDownloadGrants } from "../../apps/controller/src/drivers/repo/github/actions-downloads.ts";
import assert from "node:assert/strict";
import { ComputeCleanupFailedError } from "../../apps/controller/src/drivers/compute/cleanup-failure.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  OpenShellGateway,
  openShellProviderName,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { resolveModelCredentialPreset } from "../../apps/controller/src/composition/model-credential-presets.ts";

import { restrictRepositoryPullRequestCreation } from "../../apps/controller/src/drivers/repo/access/delivery.ts";
import {
  githubCredentialRule,
  githubIssueCreationRequest,
  githubPullRequestCreationRequest,
  resolveGitHubRepositoryBinding,
  requireGitHubApp,
  validateGitHubRepositoryRegistry,
  type GitHubRepositoryRegistry,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import {
  OpenShellCredentialDeliveryRefusedError,
  openShellPushedPolicyMatches,
} from "../../apps/controller/src/drivers/credential-proxy/openshell/pushed-provider.ts";
import {
  narrowOpenShellRepositoryRoutes,
  openShellRepositoryCredentialRequests,
  openShellRepositoryDeploymentPolicy,
} from "../../apps/controller/src/drivers/credential-proxy/openshell/repository-policy.ts";
import { isNativeStagedRepositoryRevision } from "../../packages/contracts/src/credential-deployment.ts";
import { isAllowedDirectCredentialEnvironment } from "../../packages/contracts/src/secret-bindings.ts";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  bundledImage,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import {
  hasPublicGitReads,
  PUBLIC_GIT_READ_RULE_NAME,
  publicGitReadRule,
} from "../../apps/controller/src/drivers/sandbox/openshell/git-network-policy.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellProjectedCredentialProviderName,
  OpenShellPublicGitReadConflict,
} from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import {
  GrpcOpenShellGatewayClient,
  OpenShellAdmissionLimitError,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OpenShellGatewayFailure } from "../../apps/controller/src/backends/openshell/gateway-errors.ts";
import {
  reduceStagedCredentialPolicy,
  stagedCredentialPolicies,
} from "../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { openShellEndpointAddresses } from "../../apps/controller/src/drivers/sandbox/openshell/endpoint-addresses.ts";
import { openShellPolicyBaselineDigest } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell/driver.ts";
import { ANY_EXECUTABLE, pathCovered } from "../../packages/contracts/src/index.ts";
import {
  ISSUES_ONLY_WRITE_ADMITTED,
  ISSUES_ONLY_WRITE_REFUSED,
  MIXED_WRITE_ADMITTED,
  MIXED_WRITE_REFUSED,
  UNIFORM_WRITE_ADMITTED,
  UNIFORM_WRITE_REFUSED,
  type GitHubWriteCase,
} from "./github-repository-write-cases.ts";
import type {
  AgentRevision,
  Backend,
  CredentialInjectionRule,
  DeploymentCredentialBinding,
  DeploymentPolicy,
  DeploymentRequestMatch,
  CredentialDeploymentContext,
  SandboxNetworkGrant,
  SandboxPolicySnapshot,
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import { grpc, loader, openShellService, type Grpc } from "../helpers/openshell-grpc-sdk.ts";
import { digest, routedOptions } from "../helpers/kubernetes-routed-scenarios.mjs";
import { bindWireServer } from "./openshell-gateway-wire-fixture.ts";
import {
  createDedicatedDeployEnrollmentFixture,
  createDedicatedDeployKubernetesFixture,
} from "./kubernetes-dedicated-deploy-fixture.ts";
import {
  buildSandboxInstallation,
  openShellWorkspaceHarnessConfiguration,
} from "../integration/sandbox-driver-installation-fixture.ts";
import { completeSandboxRevision } from "../integration/sandbox-driver-revision-fixture.ts";
import {
  ActivationPendingError,
  CredentialDeploymentAuthorizationError,
  CredentialDeploymentFailedError,
  CredentialWithdrawalRefusedError,
  DependencyUnavailableError,
  RepositoryCredentialAuthorityError,
  SandboxGatewayUnauthorizedError,
  TokenServiceSourceInputError,
  WorkClaimLostError,
} from "../../packages/occ/src/errors.ts";
import { InstalledDriver } from "../../packages/occ/src/installed-driver.ts";
import { repositoryAccessAuthorizesStagedRevision } from "../../packages/occ/src/index.ts";
import { pluginCredentialRequests } from "../../packages/occ/src/plugin-credential-bindings.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/state/platform-state.ts";

type BindingTarget = Omit<DeploymentCredentialBinding, "injectionPolicy">;
type Wire = Record<string, unknown>;
type Handler = (request: Wire) => Wire | undefined;
type ConfigureInput = Parameters<OpenShellCredentialProxyDriver["configureDeployment"]>[1];
type Metadata = {
  id: string;
  name: string;
  workspace: string;
  resource_version: string;
  labels: Record<string, string>;
  annotations?: Record<string, string>;
};
type Provider = {
  metadata: Metadata;
  type: string;
  profile_workspace: string;
  config: Record<string, string>;
};

const namespace = {
  id: "namespace-1",
  name: "tenant",
  status: "ready",
  createdAt: "2026-11-20T00:00:00Z",
} as const;
const binding = {
  sourceRef: {
    kind: "credential_source",
    id: "cs_model",
    namespaceId: namespace.id,
  },
  bindingRef: "model",
  consumer: { kind: "model", providerId: "openai" },
  projection: { environment: "OPENAI_API_KEY" },
} as const;
const request = {
  binary: "/usr/local/bin/codex",
  host: "api.openai.com",
  ports: [{ from: 443, to: 443 }],
  requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
} satisfies DeploymentRequestMatch;
const injection = {
  allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
} as const;
const configuration = {
  targetRef: {
    namespaceId: namespace.id,
    agentId: "agent-1",
    revisionId: "revision-1",
    sandboxId: "f1d7e6c5-1b2a-4c3d-8e9f-102938475601",
  },
  configurationId: "configuration-1",
} as const;
const secondConfiguration = {
  targetRef: {
    namespaceId: namespace.id,
    agentId: "agent-2",
    revisionId: "revision-2",
    sandboxId: "f1d7e6c5-1b2a-4c3d-8e9f-102938475620",
  },
  configurationId: "configuration-2",
} as const;
const labels = {
  "app.kubernetes.io/managed-by": "openclaw-enterprise",
  "openclaw.dev/namespace": namespace.id,
  "openclaw.dev/agent": configuration.targetRef.agentId,
  "openclaw.dev/revision": configuration.targetRef.revisionId,
};
const annotations = {
  "openclaw.dev/namespace-id": namespace.id,
  "openclaw.dev/agent-id": configuration.targetRef.agentId,
  "openclaw.dev/revision-id": configuration.targetRef.revisionId,
  "openclaw.dev/configuration-id": configuration.configurationId,
};

function record(value: unknown): Wire {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Wire;
}

function sourcePolicyFrom(effective: Wire): Wire {
  const source = structuredClone(effective);
  for (const rule of Object.values(record(source.network_policies))) {
    for (const endpoint of record(rule).endpoints as Wire[]) {
      // OpenShell stamps this field when it composes the effective policy.
      Reflect.deleteProperty(endpoint, "provider_credentialed");
    }
  }
  return source;
}

function policyUsesProvider(policy: unknown, provider: string): boolean {
  const networks = record(policy).network_policies;
  return Object.values(record(networks)).some((rule) =>
    ((record(rule).endpoints as Wire[] | undefined) ?? []).some(
      (endpoint) => record(endpoint.credential_binding ?? {}).provider === provider,
    ),
  );
}

async function fixture(
  t: TestContext,
  workspaceNamespace: string = namespace.name,
  namespaceId: string = namespace.id,
  workspaceStorage?: "provider",
  sandboxAddresses?: ReturnType<typeof openShellEndpointAddresses>,
) {
  const placedNamespace = { ...namespace, id: namespaceId, name: workspaceNamespace };
  const sandbox = {
    metadata: {
      id: configuration.targetRef.sandboxId as string,
      name: "held-sandbox",
      workspace: placedNamespace.name,
      resource_version: "5",
      labels: { ...labels } as Record<string, string>,
      annotations: { ...annotations } as Record<string, string>,
    },
    spec: {
      providers: [] as string[],
      provider_attachment_epoch: "",
      policy: undefined as Wire | undefined,
    },
    status: {} as Wire,
  };
  const sandboxes = [sandbox];
  const state = {
    profile: undefined as Wire | undefined,
    provider: undefined as Provider | undefined,
    additionalProfiles: new Map<string, Wire>(),
    additionalProviders: new Map<string, Provider>(),
    additionalProviderStatuses: new Map<string, Wire>(),
    creates: [] as Wire[],
    updates: [] as Wire[],
    policyUpdates: [] as Wire[],
    policyUpdateReadback: "normal" as "normal" | "widened" | "widened-addresses",
    attaches: [] as Wire[],
    detaches: [] as Wire[],
    detachReceipts: new Map<string, Wire>(),
    routeWithdrawals: [] as { sandboxId: string; bindingRef: string }[],
    deletes: [] as Wire[],
    profileDeletes: [] as Wire[],
    sandboxReads: 0,
    sandboxPresent: true,
    sandboxInventoryMode: "normal" as "normal" | "second-page" | "repeated-token",
    workspaceDenied: false,
    sandboxReadMode: "normal" as "normal" | "unavailable-after-detach",
    detachMode: "normal" as "normal" | "permission-denied",
    deleteMode: "normal" as "normal" | "unavailable" | "other-precondition",
    config: undefined as Wire | undefined,
    policyStatus: undefined as Wire | undefined,
    providerStatus: undefined as Wire | undefined,
    statusReads: [] as Wire[],
    createMode: "normal" as "normal" | "stale-winner",
    updateReadiness: "converge" as "converge" | "cancel-pending" | "stale-ready",
    abortOnPending: undefined as (() => void) | undefined,
    attachMode: "normal" as
      | "normal"
      | "cas-race"
      | "provider-race"
      | "receipt-provider-id-mismatch"
      | "missing-receipt"
      | "invalid-receipt-time"
      | "receipt-epoch-mismatch"
      | "permission-denied"
      | "admission-limit"
      | "incarnation-race"
      | "detach-race",
    onNextSandboxRead: undefined as (() => void) | undefined,
    onNextProviderStatus: undefined as (() => void) | undefined,
    detachOnNextSandboxRead: false,
  };
  const providerFor = (name: string) =>
    state.provider?.metadata.name === name ? state.provider : state.additionalProviders.get(name);
  const profileFor = (name: string) =>
    state.profile?.id === name ? state.profile : state.additionalProfiles.get(name);
  const providerStatusFor = (name: string) =>
    state.provider?.metadata.name === name
      ? state.providerStatus
      : state.additionalProviderStatuses.get(name);
  const liveSandbox = (name: string) =>
    sandboxes.find(
      (candidate) =>
        candidate.metadata.name === name && (candidate !== sandbox || state.sandboxPresent),
    );
  const advanceProviderEnvironment = (status: Wire) => {
    const desired = record(record(status.receipt).desired);
    const observed = record(status.observed);
    Object.assign(record(sandbox.status.configuration_admission), {
      provider_env_revision: desired.provider_env_revision,
    });
    Object.assign(state.config!, { provider_env_revision: desired.provider_env_revision });
    Object.assign(observed, {
      provider_env_revision: desired.provider_env_revision,
      sequence: String(BigInt(String(observed.sequence)) + 1n),
    });
    status.state = "PROVIDER_READINESS_STATE_READY";
  };
  const methods: Record<string, Handler> = {
    ListSandboxes: (input) => {
      assert.equal(record(input.workspace_scope).workspace, placedNamespace.name);
      const pageToken = String(input.page_token ?? "");
      if (state.sandboxInventoryMode === "repeated-token") {
        return { sandboxes: [], next_page_token: "again" };
      }
      const live = sandboxes.filter((candidate) => candidate !== sandbox || state.sandboxPresent);
      if (state.sandboxInventoryMode === "second-page") {
        // Keep the last Sandbox on page two, even when it is the only one.
        if (pageToken === "") {
          return { sandboxes: live.slice(0, -1), next_page_token: "page-two" };
        }
        assert.equal(pageToken, "page-two");
        return { sandboxes: live.slice(-1) };
      }
      return { sandboxes: live };
    },
    GetSandbox: (input) => {
      state.sandboxReads++;
      if (state.sandboxReadMode === "unavailable-after-detach" && state.detaches.length > 0) {
        throw Object.assign(new Error("Gateway unavailable"), { code: grpc.status.UNAVAILABLE });
      }
      const target = liveSandbox(String(input.name));
      if (!target || state.workspaceDenied) {
        return undefined;
      }
      const onRead = state.onNextSandboxRead;
      state.onNextSandboxRead = undefined;
      onRead?.();
      if (state.detachOnNextSandboxRead) {
        target.spec.providers = [];
        target.metadata.resource_version = "7";
        state.detachOnNextSandboxRead = false;
      }
      return { sandbox: target };
    },
    StopSandbox: (input) => {
      assert.equal(record(input.workspace_scope).workspace, placedNamespace.name);
      const target = liveSandbox(String(input.name));
      assert.ok(target);
      // Stock StopSandbox stops execution and keeps Sandbox policy and Provider membership.
      target.status.phase = "SANDBOX_PHASE_STOPPED";
      target.metadata.resource_version = String(BigInt(target.metadata.resource_version) + 1n);
      state.config = undefined;
      if (state.policyStatus) {
        record(state.policyStatus.revision).status = "POLICY_STATUS_PENDING";
        delete state.policyStatus.active_version;
      }
      return { sandbox: target };
    },
    GetGatewayInfo: () => ({
      extensions: [
        {
          kind: 2,
          configured_name: "openshell-driver-db-credstore",
          implementation_name: "openshell/openshell-driver-db-credstore",
        },
      ],
    }),
    GetWorkspace: (input) => {
      if (state.workspaceDenied) {
        throw Object.assign(new Error("Workspace role denied"), {
          code: grpc.status.PERMISSION_DENIED,
        });
      }
      if (String(input.name) === "default") {
        return {
          workspace: {
            metadata: {
              id: "f1d7e6c5-1b2a-4c3d-8e9f-102938475600",
              name: "default",
              labels: {},
            },
            status: { phase: "WORKSPACE_PHASE_ACTIVE" },
          },
        };
      }
      return {
        workspace: {
          metadata: {
            id: "workspace-id",
            name: placedNamespace.name,
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/namespace-id": placedNamespace.id,
            },
          },
          status: { phase: "WORKSPACE_PHASE_ACTIVE" },
        },
      };
    },
    GetProvider: (input) => {
      if (state.attachMode === "detach-race" && state.attaches.length > 0) {
        state.detachOnNextSandboxRead = true;
      }
      const provider = providerFor(String(input.name));
      return provider && { provider };
    },
    ListProviders: (input) => {
      assert.equal(record(input.workspace_scope).workspace, placedNamespace.name);
      return {
        providers: [
          ...(state.provider ? [state.provider] : []),
          ...state.additionalProviders.values(),
        ],
      };
    },
    DetachSandboxProvider: (input) => {
      state.detaches.push(input);
      if (state.detachMode === "permission-denied") {
        throw Object.assign(new Error("upstream-private-detail"), {
          code: grpc.status.PERMISSION_DENIED,
        });
      }
      const target = liveSandbox(String(input.sandbox));
      assert.ok(target);
      const provider = String(input.provider);
      const stoppedPolicy =
        target === sandbox && target.status.phase === "SANDBOX_PHASE_STOPPED"
          ? record(state.policyStatus!.revision).policy
          : undefined;
      if (
        (target.spec.policy && policyUsesProvider(target.spec.policy, provider)) ||
        (stoppedPolicy && policyUsesProvider(stoppedPolicy, provider)) ||
        (target === sandbox &&
          state.config?.policy &&
          policyUsesProvider(state.config.policy, provider))
      ) {
        throw Object.assign(new Error("Provider is still referenced by policy"), {
          code: grpc.status.FAILED_PRECONDITION,
        });
      }
      const detached = target.spec.providers.includes(provider);
      target.spec.providers = target.spec.providers.filter((name) => name !== provider);
      const mutationId = randomUUID();
      if (detached) {
        target.metadata.resource_version = String(BigInt(target.metadata.resource_version) + 1n);
        target.spec.provider_attachment_epoch = mutationId;
      }
      const receipt = {
        receipt_id: randomUUID(),
        mutation_id: mutationId,
        kind: "PROVIDER_MUTATION_KIND_DETACH",
        workspace: placedNamespace.name,
        provider,
        desired: {
          sandbox_id: target.metadata.id,
          sandbox: target.metadata.name,
          attachment_epoch: target.spec.provider_attachment_epoch,
          provider_env_revision: String(state.config?.provider_env_revision ?? "1"),
          config_revision: String(state.config?.config_revision ?? "1"),
          policy_hash: String(state.config?.policy_hash ?? "b".repeat(64)),
        },
        persisted_time: { seconds: String(Math.floor(Date.now() / 1_000)), nanos: 0 },
      };
      state.detachReceipts.set(receipt.receipt_id, receipt);
      return { detached, receipt };
    },
    DeleteProvider: (input) => {
      state.deletes.push(input);
      if (state.deleteMode === "unavailable") {
        throw Object.assign(new Error("Gateway unavailable"), { code: grpc.status.UNAVAILABLE });
      }
      if (state.deleteMode === "other-precondition") {
        throw Object.assign(new Error("Workspace mutation is unavailable"), {
          code: grpc.status.FAILED_PRECONDITION,
        });
      }
      const name = String(input.name);
      const using = sandboxes
        .filter(
          (target) => liveSandbox(target.metadata.name) && target.spec.providers.includes(name),
        )
        .map((target) => target.metadata.name)
        .sort();
      if (using.length) {
        // Stock OpenShell rejects deletion under its Workspace mutation guard while any Sandbox
        // still references the Provider. This controlled transport reproduces that native boundary.
        throw Object.assign(
          new Error(`provider '${name}' is attached to sandbox(es): ${using.join(", ")}`),
          {
            code: grpc.status.FAILED_PRECONDITION,
          },
        );
      }
      assert.ok(providerFor(name));
      if (state.provider?.metadata.name === name) {
        state.provider = undefined;
      } else {
        state.additionalProviders.delete(name);
      }
      return { outcome: "DELETION_OUTCOME_COMPLETED" };
    },
    DeleteProviderProfile: (input) => {
      state.profileDeletes.push(input);
      const id = String(input.id);
      assert.equal(providerFor(id), undefined);
      assert.ok(profileFor(id));
      if (state.profile?.id === id) {
        state.profile = undefined;
      } else {
        state.additionalProfiles.delete(id);
      }
      return { outcome: "DELETION_OUTCOME_COMPLETED" };
    },
    GetProviderProfile: (input) => {
      const profile = profileFor(String(input.id));
      return profile && { profile };
    },
    ListProviderProfiles: (input) => {
      assert.equal(record(input.workspace_scope).workspace, placedNamespace.name);
      return {
        profiles: [...(state.profile ? [state.profile] : []), ...state.additionalProfiles.values()],
      };
    },
    GetSandboxConfig: () => state.config,
    GetSandboxPolicyStatus: () => state.policyStatus,
    UpdateConfig: (input) => {
      state.policyUpdates.push(input);
      const target = liveSandbox(String(input.sandbox));
      assert.ok(target);
      assert.equal(input.expected_resource_version, target.metadata.resource_version);
      const source = structuredClone(record(input.policy));
      const stopped = target.status.phase === "SANDBOX_PHASE_STOPPED";
      if (!stopped) {
        target.spec.policy = source;
      }
      target.metadata.resource_version = String(BigInt(target.metadata.resource_version) + 1n);
      const version = Number(record(state.policyStatus!.revision).version) + 1;
      state.policyStatus = {
        revision: {
          version,
          status: stopped ? "POLICY_STATUS_PENDING" : "POLICY_STATUS_LOADED",
          policy: source,
          policy_hash: "a".repeat(64),
        },
        ...(stopped ? {} : { active_version: version }),
      };
      if (state.config) {
        const effective = structuredClone(source);
        for (const rule of Object.values(record(effective.network_policies))) {
          for (const endpoint of record(rule).endpoints as Wire[]) {
            if (endpoint.credential_binding) {
              endpoint.provider_credentialed = true;
            }
          }
        }
        if (state.policyUpdateReadback === "widened-addresses") {
          const rule = record(record(effective.network_policies).baseline);
          const endpoint = (rule.endpoints as Wire[])[0]!;
          assert.ok(Array.isArray(endpoint.allowed_ips));
          endpoint.allowed_ips.push("192.168.10.0/24");
        }
        if (state.policyUpdateReadback === "widened") {
          record(effective.network_policies).unexpected_github = {
            name: "unexpected_github",
            binaries: [{ path: "/usr/bin/curl" }],
            endpoints: [{ host: "github.com", ports: [443] }],
          };
        }
        Object.assign(state.config, { policy: effective, version, configuration_admitted: true });
        if (target.status.configuration_admission) {
          record(target.status.configuration_admission).policy_version = version;
        }
      }
      return { version };
    },
    GetSandboxProviderStatus: (input) => {
      state.statusReads.push(input);
      const onRead = state.onNextProviderStatus;
      state.onNextProviderStatus = undefined;
      onRead?.();
      const detach = state.detachReceipts.get(String(input.receipt_id));
      if (detach) {
        assert.equal(input.sandbox, record(detach.desired).sandbox);
        assert.equal(input.provider, detach.provider);
        assert.equal(record(input.workspace_scope).workspace, detach.workspace);
        return { status: { state: "PROVIDER_READINESS_STATE_REVOKED", receipt: detach } };
      }
      const status = providerStatusFor(String(input.provider));
      if (!status) {
        return undefined;
      }
      if (input.receipt_id !== undefined) {
        if (input.receipt_id !== record(status.receipt).receipt_id) {
          return undefined;
        }
        const received = structuredClone(status);
        if (received.state === "PROVIDER_READINESS_STATE_PENDING") {
          if (state.updateReadiness === "converge") {
            // The Gateway first reports PENDING; the controlled supervisor then installs v2.
            advanceProviderEnvironment(status);
          } else if (state.updateReadiness === "cancel-pending") {
            setImmediate(() => state.abortOnPending?.());
          }
        }
        return { status: received };
      }
      // A provider-only query creates a new Gateway-owned OBSERVE receipt.
      const receiptId = randomUUID();
      const receipt = record(status.receipt);
      receipt.receipt_id = receiptId;
      receipt.mutation_id = receiptId;
      receipt.kind = "PROVIDER_MUTATION_KIND_OBSERVE";
      if (status.operation) {
        record(status.operation).operation_id = receiptId;
      }
      return { status };
    },
    ImportProviderProfiles: (input) => {
      const profiles = input.profiles as Wire[];
      const profile: Wire = {
        ...record(profiles[0]?.profile),
        resource_version: "1",
        scope: "workspace",
      };
      if (!state.profile) {
        state.profile = profile;
      } else {
        state.additionalProfiles.set(String(profile.id), profile);
      }
      return { imported: true };
    },
    CreateProvider: (input) => {
      const supplied = record(input.provider);
      const metadata = record(supplied.metadata);
      state.creates.push(input);
      const provider: Provider = {
        metadata: {
          ...metadata,
          id: state.creates.length === 1 ? "f1d7e6c5-1b2a-4c3d-8e9f-102938475602" : randomUUID(),
          name: String(metadata.name),
          workspace: placedNamespace.name,
          resource_version: "7",
          labels: metadata.labels as Record<string, string>,
        },
        type: String(supplied.type),
        profile_workspace: String(supplied.profile_workspace),
        config: supplied.config as Record<string, string>,
      };
      if (!state.provider) {
        state.provider = provider;
      } else {
        state.additionalProviders.set(provider.metadata.name, provider);
      }
      if (state.createMode === "stale-winner") {
        provider.config = { oce_source_version: "source-v0" };
        throw Object.assign(new Error("already exists"), { code: grpc.status.ALREADY_EXISTS });
      }
      return { provider };
    },
    UpdateProvider: (input) => {
      state.updates.push(input);
      const supplied = record(input.provider);
      const metadata = record(supplied.metadata);
      const name = String(metadata.name);
      const provider = providerFor(name);
      if (!provider || metadata.resource_version !== provider.metadata.resource_version) {
        throw Object.assign(new Error("Provider resource version changed"), {
          code: grpc.status.ABORTED,
        });
      }
      provider.config = {
        ...provider.config,
        ...(supplied.config as Record<string, string> | undefined),
      };
      provider.metadata.resource_version = String(BigInt(provider.metadata.resource_version) + 1n);
      const mutationId = randomUUID();
      const receipts: Wire[] = [];
      if (sandbox.spec.providers.includes(name)) {
        const prior = providerStatusFor(name);
        assert.ok(
          prior || sandbox.status.configuration_activated === false,
          "An attached Provider update needs either an idle target or simulated supervisor evidence.",
        );
        const receiptId = randomUUID();
        const time = { seconds: String(Math.floor(Date.now() / 1_000)), nanos: 0 };
        const priorDesired = prior && record(record(prior.receipt).desired);
        // A persisted update advances the generation even when its supervisor evidence is stale.
        const priorRevision = BigInt(String(priorDesired?.provider_env_revision ?? 0));
        const loadedRevision = BigInt(String(state.config?.provider_env_revision ?? 0));
        const lastRevision = priorRevision > loadedRevision ? priorRevision : loadedRevision;
        const desired = {
          ...(priorDesired ?? {
            sandbox_id: sandbox.metadata.id,
            sandbox: sandbox.metadata.name,
            attachment_epoch: sandbox.spec.provider_attachment_epoch,
            provider_id: provider.metadata.id,
          }),
          provider_resource_version: provider.metadata.resource_version,
          ...(priorDesired && {
            provider_env_revision: String(lastRevision + 1n),
          }),
        };
        const receipt = {
          receipt_id: receiptId,
          mutation_id: mutationId,
          provider: name,
          workspace: placedNamespace.name,
          kind: "PROVIDER_MUTATION_KIND_UPDATE",
          desired,
          persisted_time: time,
        };
        receipts.push(receipt);
        if (prior) {
          const observed = { ...record(prior.observed) };
          // Controlled Gateway admission and supervisor evidence advance only when v2 serves.
          const updated = {
            ...prior,
            state:
              state.updateReadiness === "stale-ready"
                ? "PROVIDER_READINESS_STATE_READY"
                : "PROVIDER_READINESS_STATE_PENDING",
            receipt,
            operation: { operation_id: receiptId, state: 2, outcome: 1, completed_time: time },
            observed,
            observed_time: time,
            evaluated_time: time,
          };
          if (state.provider === provider) {
            state.providerStatus = updated;
          } else {
            state.additionalProviderStatuses.set(name, updated);
          }
        }
      }
      return { provider, mutation_id: mutationId, target_receipts: receipts };
    },
    AttachSandboxProvider: (input) => {
      state.attaches.push(input);
      if (state.attachMode === "permission-denied" || state.attachMode === "admission-limit") {
        throw Object.assign(new Error("upstream-private-detail"), {
          code:
            state.attachMode === "permission-denied"
              ? grpc.status.PERMISSION_DENIED
              : grpc.status.RESOURCE_EXHAUSTED,
          details:
            state.attachMode === "admission-limit"
              ? "caller has reached the durable mutation admission limit; upstream-private-detail"
              : "upstream-private-detail",
        });
      }
      const target = liveSandbox(String(input.sandbox));
      assert.ok(target);
      if (state.attachMode === "cas-race") {
        target.metadata.resource_version = "6";
      }
      if (state.attachMode === "incarnation-race") {
        // Native attach resolves the name again, so a new ID can have the same version.
        target.metadata.id = "f1d7e6c5-1b2a-4c3d-8e9f-102938475603";
      }
      if (input.expected_resource_version !== target.metadata.resource_version) {
        throw Object.assign(new Error("resource version changed"), {
          code: grpc.status.ABORTED,
        });
      }
      const provider = String(input.provider);
      const attachedProvider = providerFor(provider);
      assert.ok(attachedProvider);
      const providerId = attachedProvider.metadata.id;
      const providerResourceVersion = attachedProvider.metadata.resource_version;
      const mutationId = randomUUID();
      target.spec.providers.push(provider);
      target.spec.provider_attachment_epoch = mutationId;
      target.metadata.resource_version = String(BigInt(target.metadata.resource_version) + 1n);
      if (state.attachMode === "provider-race") {
        attachedProvider.metadata.resource_version = "8";
      }
      const receipt = {
        receipt_id: randomUUID(),
        mutation_id: mutationId,
        provider,
        workspace: placedNamespace.name,
        kind: "PROVIDER_MUTATION_KIND_ATTACH",
        desired: {
          sandbox_id: target.metadata.id,
          sandbox: target.metadata.name,
          attachment_epoch:
            state.attachMode === "receipt-epoch-mismatch" ? randomUUID() : mutationId,
          provider_id:
            state.attachMode === "receipt-provider-id-mismatch"
              ? "f1d7e6c5-1b2a-4c3d-8e9f-102938475604"
              : providerId,
          provider_resource_version: providerResourceVersion,
        },
        persisted_time: {
          seconds: "1790000000",
          nanos: state.attachMode === "invalid-receipt-time" ? 1_000_000_000 : 123,
        },
      };
      return {
        sandbox: target,
        attached: true,
        ...(state.attachMode === "missing-receipt" ? {} : { receipt }),
      };
    },
  };
  const options = {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: false,
    oneofs: true,
  };
  const production = openShellService(
    grpc.loadPackageDefinition(
      loader.loadSync(
        join(
          import.meta.dirname,
          "../../apps/controller/src/backends/openshell/proto/gateway.proto",
        ),
        options,
      ),
    ),
  );
  const independent = openShellService(
    grpc.loadPackageDefinition(
      loader.loadSync(
        join(import.meta.dirname, "../fixtures/openshell-managed-workspace-wire.proto"),
        options,
      ),
    ),
  );
  const service: Grpc.ServiceDefinition = Object.fromEntries(
    Object.keys(methods).map((name) => {
      const definition =
        name === "AttachSandboxProvider" || name === "StopSandbox"
          ? independent[name]
          : production[name];
      assert.ok(definition);
      return [name, definition];
    }),
  );
  const server = new grpc.Server();
  server.addService(
    service,
    Object.fromEntries(
      Object.entries(methods).map(([name, handler]) => [
        name,
        (call: { request: Wire }, done: Grpc.sendUnaryData<Wire>) => {
          try {
            const reply = handler(call.request);
            done(reply ? null : { code: grpc.status.NOT_FOUND }, reply);
          } catch (error) {
            done(error as Error);
          }
        },
      ]),
    ),
  );
  const port = await bindWireServer(server);
  const client = new GrpcOpenShellGatewayClient({
    endpoint: `127.0.0.1:${port}`,
    ...(sandboxAddresses && { sandboxAddresses }),
  });
  t.after(() => {
    client.close();
    server.forceShutdown();
  });
  const runtimeProvider = "fixture-runtime-files";
  const selectedSandbox = {
    workspaceStorage,
    id: "sandbox",
    implementation: "openshell",
    gitRuntimeProviderName: () => runtimeProvider,
    harnessResource: ({ revision }: { revision: { agentId: string; id: string } }) => ({
      namespaceName: placedNamespace.name,
      resourceName:
        sandboxes.find(
          (candidate) =>
            candidate.metadata.annotations["openclaw.dev/agent-id"] === revision.agentId &&
            candidate.metadata.annotations["openclaw.dev/revision-id"] === revision.id,
        )?.metadata.name ?? sandbox.metadata.name,
      agentId: revision.agentId,
      revisionId: revision.id,
    }),
    async withdrawStagedCredentialRoute(
      _context: CredentialDeploymentContext,
      sandboxId: string,
      bindingRef: string,
    ) {
      // The test supplies policy readback. The Sandbox suite verifies policy reduction itself.
      state.routeWithdrawals.push({ sandboxId, bindingRef });
    },
  } as unknown as SandboxDriver &
    Pick<
      import("../../apps/controller/src/drivers/sandbox/openshell/driver.ts").OpenShellSandboxDriver,
      "gitRuntimeProviderName" | "withdrawStagedCredentialRoute"
    >;
  const backend: Backend<OpenShellGateway> = {
    id: "backend",
    client: new OpenShellGateway({ serviceName: "openshell" }, { gatewayClient: client }),
    drivers: { sandbox: selectedSandbox.id },
  };
  const createProxy = (tokenServiceImplementation: string) =>
    new OpenShellCredentialProxyDriver({
      id: selectedSandbox.id,
      implementation: selectedSandbox.implementation,
      backend,
      sandbox: selectedSandbox,
      tokenServiceImplementation,
    });
  const proxy = createProxy("occ/token-service");
  proxy.bindSourceNamespaceResolver(async (sourceRef) => {
    assert.equal(sourceRef.namespaceId, namespace.id);
    return placedNamespace;
  });
  // Exercise the admitted runtime provider key separately from the catalog ModelProvider ID.
  // This controlled Gateway fixture does not qualify a real Agent or native enforcement.
  const revision = completeSandboxRevision({
    namespaceId: namespace.id,
    agentId: configuration.targetRef.agentId,
    id: configuration.targetRef.revisionId,
    sandboxDriverId: selectedSandbox.id,
    harness: { id: "codex", version: "1", mode: "dedicated" },
  });
  const context = {
    namespace: placedNamespace,
    revision: {
      ...revision,
      configurationId: configuration.configurationId,
      harness: { ...revision.harness, modelProviderId: "mp_catalog" },
      credentialDeployment: {
        driver: {
          id: selectedSandbox.id,
          implementation: "openshell",
          configurationId: "a".repeat(64),
        },
        proxyDriverId: proxy.id,
        networkAccessPolicy: { allowed: [request] },
        bindings: [{ ...binding, injectionPolicy: injection }],
      },
    },
    signal: t.signal,
  } satisfies CredentialDeploymentContext;
  let resolutions = 0;
  let resolvedCredential = { credential: "synthetic-material", version: "source-v1" };
  const sourceVersions = new Map<string, string>();
  proxy.bindSourceVersionResolver(async (source) => {
    if (source.id === binding.sourceRef.id) {
      return resolvedCredential.version;
    }
    const version = sourceVersions.get(source.id);
    assert.ok(version);
    return version;
  });
  proxy.bindSourceRevisionResolver(async (_sourceRef, agentId, revisionId) => {
    assert.equal(agentId, context.revision.agentId);
    assert.equal(revisionId, context.revision.id);
    return {
      revision: context.revision,
      activeBindingRefs: new Set(
        context.revision.credentialDeployment!.bindings.map(({ bindingRef }) => bindingRef),
      ),
    };
  });
  const suppliedBinding = {
    bindingRef: binding.bindingRef,
    resolveCredential: async () => {
      resolutions++;
      return resolvedCredential;
    },
  };
  const configure = (overrides: Partial<ConfigureInput> = {}) =>
    proxy.configureDeployment(context, {
      ...configuration,
      bindings: [suppliedBinding],
      ...overrides,
    });
  const notify = (version?: string, signal: AbortSignal = t.signal) =>
    proxy.notifyCredentialUpdated(
      { sourceRef: binding.sourceRef, ...(version === undefined ? {} : { version }) },
      suppliedBinding.resolveCredential,
      signal,
    );
  const observeServing = (endpointPath?: string) => {
    assert.ok(state.provider);
    const provider = state.provider;
    const policyVersion = 7;
    const policyHash = "b".repeat(64);
    const configRevision = "11";
    const providerEnvRevision = "12";
    const instanceId = "f1d7e6c5-1b2a-4c3d-8e9f-102938475610";
    const processId = "f1d7e6c5-1b2a-4c3d-8e9f-102938475611";
    const networkId = "f1d7e6c5-1b2a-4c3d-8e9f-102938475613";
    const time = { seconds: String(Math.floor(Date.now() / 1_000)), nanos: 0 };
    const endpoint = {
      host: request.host,
      ...(endpointPath && { path: endpointPath }),
      ports: [443],
      protocol: "rest",
      enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      rules: [{ allow: { method: "POST", path: "/v1/responses" } }],
      credential_binding: { provider: provider.metadata.name },
      provider_credentialed: true,
    };
    // This is controlled Gateway state installed by the Sandbox owner, not a Proxy policy write.
    const rule = { name: "model", binaries: [{ path: request.binary }], endpoints: [endpoint] };
    const policy = { version: 1, network_policies: { model: rule } };
    sandbox.spec.policy = sourcePolicyFrom(policy);
    sandbox.status = {
      phase: "SANDBOX_PHASE_READY",
      configuration_activated: true,
      main_process_instance_id: networkId,
      main_process_started_time: time,
      configuration_admission: {
        instance_id: instanceId,
        state: 2,
        policy_version: policyVersion,
        policy_hash: policyHash,
        config_revision: configRevision,
        provider_env_revision: providerEnvRevision,
      },
    };
    state.config = {
      policy,
      version: policyVersion,
      policy_hash: policyHash,
      config_revision: configRevision,
      provider_env_revision: providerEnvRevision,
      provider_attachment_epoch: sandbox.spec.provider_attachment_epoch,
      configuration_admitted: true,
      configuration_instance_id: instanceId,
      policy_source: 1,
      policy_validation_failure_mode: "fail_closed",
      workspace: placedNamespace.name,
    };
    state.policyStatus = {
      revision: {
        version: policyVersion,
        status: "POLICY_STATUS_LOADED",
        policy_hash: "a".repeat(64),
        policy: sourcePolicyFrom(policy),
      },
      active_version: policyVersion,
    };
    const receiptId = randomUUID();
    const desired = {
      sandbox_id: sandbox.metadata.id,
      sandbox: sandbox.metadata.name,
      attachment_epoch: sandbox.spec.provider_attachment_epoch,
      provider_id: provider.metadata.id,
      provider_resource_version: provider.metadata.resource_version,
      provider_env_revision: providerEnvRevision,
      config_revision: configRevision,
      policy_hash: policyHash,
    };
    // Stock proto3 omits the zero-valued reason from both observation and READY status.
    const observed = {
      session_id: "f1d7e6c5-1b2a-4c3d-8e9f-102938475612",
      sequence: "1",
      attachment_epoch: sandbox.spec.provider_attachment_epoch,
      provider_env_revision: providerEnvRevision,
      config_revision: configRevision,
      policy_hash: policyHash,
      credentials_installed: true,
      policy_active: true,
      launch_environment_installed: true,
      process_instance_id: processId,
    };
    state.providerStatus = {
      state: "PROVIDER_READINESS_STATE_READY",
      receipt: {
        receipt_id: receiptId,
        mutation_id: receiptId,
        kind: "PROVIDER_MUTATION_KIND_OBSERVE",
        workspace: placedNamespace.name,
        provider: provider.metadata.name,
        desired,
        persisted_time: time,
      },
      operation: { operation_id: receiptId, state: 2, outcome: 1, completed_time: time },
      observed,
      network_instance_id: networkId,
      observed_time: time,
      evaluated_time: time,
    };
    return { endpoint, rule, policy, desired, observed };
  };
  const removeCredentialRoute = () => {
    // Simulate the canonical Sandbox owner applying the next source/effective policy revision.
    const revision = record(state.policyStatus!.revision);
    for (const policy of [sandbox.spec.policy, state.config!.policy, revision.policy]) {
      Reflect.deleteProperty(record(record(policy).network_policies), "model");
    }
    const version = Number(state.config!.version) + 1;
    const configRevision = String(BigInt(String(state.config!.config_revision)) + 1n);
    const envRevision = String(BigInt(String(state.config!.provider_env_revision)) + 1n);
    const effectiveHash = "c".repeat(64);
    sandbox.metadata.resource_version = String(BigInt(sandbox.metadata.resource_version) + 1n);
    Object.assign(state.config!, {
      version,
      config_revision: configRevision,
      provider_env_revision: envRevision,
      policy_hash: effectiveHash,
    });
    Object.assign(revision, { version, policy_hash: "d".repeat(64) });
    state.policyStatus!.active_version = version;
    Object.assign(record(sandbox.status.configuration_admission), {
      policy_version: version,
      config_revision: configRevision,
      provider_env_revision: envRevision,
      policy_hash: effectiveHash,
    });
    state.providerStatus = undefined;
  };
  return {
    backend,
    client,
    endpoint: `127.0.0.1:${port}`,
    proxy,
    createProxy,
    context,
    sandbox,
    sandboxes,
    state,
    runtimeProvider,
    suppliedBinding,
    configure,
    notify,
    observeServing,
    removeCredentialRoute,
    setResolvedCredential: (credential: string, version: string) => {
      resolvedCredential = { credential, version };
    },
    sourceVersions,
    resolutions: () => resolutions,
  };
}

function addSecondSandboxTarget(f: Awaited<ReturnType<typeof fixture>>) {
  const target = secondConfiguration;
  const sandbox = structuredClone(f.sandbox);
  Object.assign(sandbox.metadata, {
    id: target.targetRef.sandboxId,
    name: "second-held-sandbox",
    resource_version: "5",
  });
  Object.assign(sandbox.metadata.labels, {
    "openclaw.dev/agent": target.targetRef.agentId,
    "openclaw.dev/revision": target.targetRef.revisionId,
  });
  Object.assign(sandbox.metadata.annotations, {
    "openclaw.dev/agent-id": target.targetRef.agentId,
    "openclaw.dev/revision-id": target.targetRef.revisionId,
    "openclaw.dev/configuration-id": target.configurationId,
  });
  sandbox.spec.providers = [];
  sandbox.spec.provider_attachment_epoch = "";
  f.sandboxes.push(sandbox);
  const context = {
    ...f.context,
    revision: {
      ...f.context.revision,
      agentId: target.targetRef.agentId,
      id: target.targetRef.revisionId,
      configurationId: target.configurationId,
    },
  } satisfies CredentialDeploymentContext;
  return { sandbox, context };
}

test("staged OpenShell Proxy accepts OCC TokenService and reuses its Provider without resolving again", async (t) => {
  const f = await fixture(t);
  const first = await f.configure();
  assert.deepEqual(first, {
    credentialProjections: [
      {
        bindingRef: binding.bindingRef,
        environment: "OPENAI_API_KEY",
        placeholder: { kind: "runtime" },
      },
    ],
  });
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.creates.length, 1);
  assert.deepEqual(record(f.state.creates[0]?.provider).credentials, {
    OPENAI_API_KEY: "synthetic-material",
  });
  assert.deepEqual(record(f.state.creates[0]?.provider).config, {
    oce_source_version: "source-v1",
  });
  assert.equal(f.state.attaches[0]?.expected_resource_version, "5");
  assert.equal(record(f.state.attaches[0]?.workspace_scope).workspace, namespace.name);
  assert.match(String(f.state.attaches[0]?.request_id), /^[0-9a-f-]{36}$/);
  assert.deepEqual(await f.configure(), first);
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.attaches.length, 1);
  assert.equal(f.state.updates.length, 0);
});

test("native Proxy prepares one Codex account Provider for the three fixed model requests", async (t) => {
  const f = await fixture(t);
  const preset = resolveModelCredentialPreset({
    presetId: "builtin_codex",
    configuration: { agents: { defaults: { model: "codex/model-fixture" } } },
    harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
  });
  assert.ok(preset);
  // A retained revision still names the Codex executable; it must keep rendering and withdrawing.
  const executable = OPEN_SHELL_CODEX_BINARIES[0];
  assert.deepEqual(
    preset.destinations.map(({ method, host, port, path }) => [method, host, port, path]),
    [
      ["POST", "chatgpt.com", 443, "/backend-api/codex/responses"],
      ["GET", "chatgpt.com", 443, "/backend-api/wham/accounts/check"],
      ["GET", "chatgpt.com", 443, "/backend-api/wham/config/bundle"],
    ],
  );
  const codexBinding = {
    ...binding,
    consumer: { kind: "model" as const, providerId: preset.providerId },
    projection: preset.projection,
  };
  const grant = {
    binary: executable,
    host: "chatgpt.com",
    ports: [{ from: 443, to: 443 }],
  };
  const requests = preset.destinations.map(({ method, path }) => ({
    ...grant,
    requestPolicy: { type: "http" as const, method, path },
  }));
  const allowedRequests = requests.map((request) => ({
    ...request,
    presentation: { header: "authorization" },
  }));
  const context: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      credentialSources: [
        {
          sourceId: binding.sourceRef.id,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId: "tokens",
        },
      ],
      harnessAuth: {
        method: "credential_source",
        sourceId: binding.sourceRef.id,
      },
      credentialDeployment: {
        ...f.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: requests },
        bindings: [{ ...codexBinding, injectionPolicy: { allowedRequests } }],
      },
    },
  };
  const codexInput = {
    ...configuration,
    bindings: [
      {
        bindingRef: codexBinding.bindingRef,
        resolveCredential: f.suppliedBinding.resolveCredential,
      },
    ],
  };
  const result = await f.proxy.configureDeployment(context, codexInput);
  assert.deepEqual(result.credentialProjections, [
    { bindingRef: "model", environment: "CODEX_ACCESS_TOKEN", placeholder: { kind: "runtime" } },
  ]);
  assert.equal(f.state.creates.length, 1);
  assert.deepEqual(record(f.state.creates[0]?.provider).credentials, {
    CODEX_ACCESS_TOKEN: "synthetic-material",
  });

  // Custody can commit while delivery still holds the previous version. A second
  // held Sandbox must wait for delivery before it can attach that Provider.
  const next = addSecondSandboxTarget(f);
  const nextContext = {
    ...context,
    revision: {
      ...context.revision,
      agentId: next.context.revision.agentId,
      id: next.context.revision.id,
      configurationId: next.context.revision.configurationId,
    },
  };
  const nextInput = { ...codexInput, ...secondConfiguration };
  f.setResolvedCredential("synthetic-replacement", "source-v2");
  await assert.rejects(f.proxy.configureDeployment(nextContext, nextInput), {
    name: ActivationPendingError.name,
    code: "CREDENTIAL_ACTIVATION_PENDING",
  });
  assert.deepEqual(next.sandbox.spec.providers, []);
  assert.equal(f.state.updates.length, 0, "preparation must leave renewal delivery to the API");

  f.sandbox.status.configuration_activated = false;
  await f.notify("source-v2");
  assert.deepEqual(await f.proxy.configureDeployment(nextContext, nextInput), result);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.updates.length, 1);
  assert.equal(next.sandbox.spec.providers.length, 1);
});

test("native Proxy delivers a managed Slack MCP binding and rejects broadened policy readback", (t) =>
  verifyMcpDelivery(t, "openclaw", "bundled"));

for (const kind of ["bundled", "imported"] as const) {
  test(`native Proxy pins ${kind} MCP requests to Codex binaries, the selected Source and tools`, (t) =>
    verifyMcpDelivery(t, "codex", kind));
}

async function verifyMcpDelivery(
  t: TestContext,
  harness: "openclaw" | "codex",
  kind: "bundled" | "imported",
) {
  const f = await fixture(t);
  const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
  assert.ok(slack);
  const imported = kind === "imported";
  const codex = harness === "codex";
  const release = {
    id: "occ-plugin:reports@unversioned",
    name: "reports",
    skills: [],
    digest: "e".repeat(64),
    mcpServers: [{ name: "reports", url: "https://reports.example.com/api/mcp" }],
  };
  const slot = imported ? "reports" : slack.slotId;
  const pluginId = imported ? release.id : slack.id;
  const sourceRef = { ...binding.sourceRef, id: "cs_slack" };
  f.sourceVersions.set(sourceRef.id, "slack-v1");
  const toolName = imported ? "list_reports" : "slack_search_messages";
  const selection = {
    enabled: true,
    releaseSha256: imported ? release.digest : slack.digest,
    driverPolicy: { servers: { [slot]: { sourceId: sourceRef.id, tools: { [toolName]: {} } } } },
  };
  const description = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId },
    ...(imported && { release }),
    selection,
    connections: { [slot]: { default: sourceRef } },
  });
  const account = description.credentials[slot]?.default;
  assert.ok(account);
  if (!imported) {
    assert.equal(account.projection.environment, "SLACK_MCP_TOKEN");
  }
  const binaries: readonly string[] = codex ? OPEN_SHELL_CODEX_BINARIES : [slack.binaryPath];
  const endpoint = imported
    ? { host: "reports.example.com", path: "/api/mcp" }
    : { host: "mcp.slack.com", path: "/mcp" };
  const requests = pluginCredentialRequests(
    description,
    account,
    {
      templateId: "ct_mcp",
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      mode: "static",
      destinations: [{ ...endpoint, port: 443, methods: ["POST"] }],
    },
    codex ? binaries : undefined,
  );
  const plugin = {
    bindingRef: JSON.stringify(["plugin", pluginId, slot, "default"]),
    sourceRef: account.sourceRef,
    consumer: {
      kind: "plugin" as const,
      pluginId,
      requirement: slot,
      connection: "default",
    },
    projection: account.projection,
  };
  const modelRequest = { ...request, binary: codex ? ANY_EXECUTABLE : "/usr/local/bin/node" };
  const deploymentFor = (rules: typeof requests, source = sourceRef) => ({
    ...f.context.revision.credentialDeployment,
    networkAccessPolicy: { allowed: [modelRequest, ...rules.map(injectionRequestMatch)] },
    bindings: [
      {
        ...binding,
        injectionPolicy: {
          allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
        },
      },
      { ...plugin, sourceRef: source, injectionPolicy: { allowedRequests: rules } },
    ],
  });
  const deployment = deploymentFor(requests);
  const context: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      harness: { ...f.context.revision.harness, id: harness },
      harnessAuth: {
        method: "credential_source",
        sourceId: binding.sourceRef.id,
      },
      credentialSources: [binding.sourceRef, sourceRef].map(({ id }) => ({
        sourceId: id,
        sourceType: "static",
        tokenServiceInstanceId: "tokens",
      })),
      plugins: {
        driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
        plugins: { [pluginId]: selection },
        ...(imported && { importedReleases: { [pluginId]: release } }),
      },
      credentialDeployment: deployment,
    },
  };
  if (codex) {
    // Staging must recheck the frozen Source, tools and executable scope on replay.
    const stage = (credentialDeployment = deployment) =>
      stagedCredentialPolicies(
        { version: 1, network_policies: {} },
        { ...context.revision, credentialDeployment },
        {
          driverId: f.proxy.id,
          implementation: "openshell",
          version: 1,
          additions: [],
          defaults: {},
        },
      );
    const { admitted } = stage();
    const { credentialRoutes } = compileOpenShellCredentialPolicy(deployment);
    const { retained, reduced } = reduceStagedCredentialPolicy(
      admitted,
      admitted,
      credentialRoutes,
      plugin.bindingRef,
    );
    assert.deepEqual(
      retained.map(({ binding }) => binding.bindingRef),
      ["model"],
    );
    assert.equal(Object.keys(record(reduced.network_policies)).length, 1);
    const refused = (policy: typeof deployment) =>
      assert.throws(() => stage(policy), OpenShellSandboxConfigurationFailure);
    refused(deploymentFor(requests, { ...sourceRef, id: "cs_other" }));
    refused(deploymentFor(requests.map((rule) => ({ ...rule, host: "other.example.com" }))));
    // The model grant and the OpenClaw worker binary must not qualify for a Codex tool.
    for (const binary of [ANY_EXECUTABLE, slack.binaryPath]) {
      refused(deploymentFor(requests.map((rule) => ({ ...rule, binary }))));
    }
    refused(deploymentFor(requests.filter(({ binary }) => binary === binaries[0])));
    refused(
      deploymentFor(
        requests.map((rule) =>
          rule.requestPolicy?.type === "mcp" && rule.requestPolicy.method === "tools/call"
            ? { ...rule, requestPolicy: { ...rule.requestPolicy, toolName: "delete_reports" } }
            : rule,
        ),
      ),
    );
  }
  let pluginResolutions = 0;
  const configured = await f.proxy.configureDeployment(context, {
    ...configuration,
    bindings: [
      f.suppliedBinding,
      {
        bindingRef: plugin.bindingRef,
        resolveCredential: async () => {
          pluginResolutions++;
          return { credential: "synthetic-slack-access-token", version: "slack-v1" };
        },
      },
    ],
  });
  assert.deepEqual(
    configured.credentialProjections,
    [binding, plugin].map((current) => ({
      bindingRef: current.bindingRef,
      environment: current.projection.environment,
      placeholder: { kind: "runtime" },
    })),
  );
  assert.equal(f.resolutions(), 1);
  assert.equal(pluginResolutions, 1);
  assert.deepEqual(
    f.state.creates.map((creation) => record(creation.provider).credentials),
    [
      { OPENAI_API_KEY: "synthetic-material" },
      { [plugin.projection.environment]: "synthetic-slack-access-token" },
    ],
  );

  // The controlled Gateway supplies the loaded Sandbox policy and per-Provider serving evidence.
  const evidence = f.observeServing();
  const modelEndpoint = (record(evidence.rule).endpoints as Wire[])[0]!;
  modelEndpoint.path = modelRequest.requestPolicy.path;
  evidence.rule.binaries = [{ path: modelRequest.binary }];
  const pluginName = openShellProjectedCredentialProviderName(
    sourceRef.id,
    plugin.projection.environment,
  );
  const pluginProvider = f.state.additionalProviders.get(pluginName);
  assert.ok(pluginProvider);
  assert.deepEqual(f.sandbox.spec.providers, [f.state.provider!.metadata.name, pluginName]);
  const mcpEndpoint = {
    ...endpoint,
    ports: [443],
    protocol: "mcp",
    mcp: { strict_tool_names: true, versions: ["2025-03-26", "2025-06-18", "2025-11-25"] },
    enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
    rules: [
      { allow: { method: "ping" } },
      { allow: { method: "initialize" } },
      { allow: { method: "notifications/initialized" } },
      { allow: { method: "tools/list" } },
      { allow: { method: "tools/call", params: { name: { glob: toolName } } } },
    ],
    credential_binding: { provider: pluginName },
    provider_credentialed: true,
  };
  for (const [index, path] of binaries.entries()) {
    const name = "mcp-" + index;
    record(evidence.policy.network_policies)[name] = {
      name,
      binaries: [{ path }],
      endpoints: [mcpEndpoint],
    };
  }
  const publishPolicy = () => {
    const sourcePolicy = sourcePolicyFrom(evidence.policy);
    f.sandbox.spec.policy = sourcePolicy;
    record(f.state.policyStatus!.revision).policy = sourcePolicy;
  };
  publishPolicy();
  const pluginStatus = structuredClone(f.state.providerStatus!);
  const receipt = record(pluginStatus.receipt);
  receipt.provider = pluginName;
  Object.assign(record(receipt.desired), {
    provider_id: pluginProvider.metadata.id,
    provider_resource_version: pluginProvider.metadata.resource_version,
  });
  f.state.additionalProviderStatuses.set(pluginName, pluginStatus);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "ready" });

  // A second tool would exceed the frozen selector even if both Gateway policy views agree.
  mcpEndpoint.rules.push({
    allow: { method: "tools/call", params: { name: { glob: "slack_delete_message" } } },
  });
  publishPolicy();
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
}

test("native Proxy isolates model and Graph Plugin delivery and rotates only the selected Source", async (t) => {
  const f = await fixture(t);
  const graph = bundledImage("occ-plugin:microsoft-graph@1.0.1");
  assert.ok(graph && "skill" in graph);
  const slot = Object.keys(graph.credentials)[0]!;
  const pluginSourceRef = { ...binding.sourceRef, id: "cs_graph" };
  f.sourceVersions.set(pluginSourceRef.id, "graph-v1");
  const selection = {
    enabled: true,
    releaseSha256: graph.digest,
    driverPolicy: { credentials: { [slot]: pluginSourceRef.id } },
  };
  const described = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId: graph.id },
    selection,
    connections: { [slot]: { default: pluginSourceRef } },
  });
  const credential = described.credentials[slot]?.default;
  assert.ok(credential);
  // The Proxy sees the narrowed GET after admission, alongside an
  // independent public route on the same host.
  const pluginRequest = {
    binary: ANY_EXECUTABLE,
    host: "graph.microsoft.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/v1.0/me/events" },
  };
  const discoveryRequest = {
    ...pluginRequest,
    requestPolicy: { ...pluginRequest.requestPolicy, path: "/v1.0/$metadata" },
  };
  const plugin = {
    bindingRef: "graph-default",
    sourceRef: pluginSourceRef,
    consumer: {
      kind: "plugin" as const,
      pluginId: graph.id,
      requirement: slot,
      connection: "default",
    },
    projection: credential.projection,
  };
  const modelRequest = { ...request, binary: ANY_EXECUTABLE };
  const context: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      harness: { ...f.context.revision.harness, id: "openclaw" },
      harnessAuth: {
        method: "credential_source",
        sourceId: binding.sourceRef.id,
      },
      credentialSources: [
        {
          sourceId: binding.sourceRef.id,
          sourceType: "static",
          tokenServiceInstanceId: "tokens",
        },
        {
          sourceId: pluginSourceRef.id,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId: "tokens",
        },
      ],
      plugins: {
        driver: { id: "openclaw-plugin", implementation: "occ/openclaw-plugin" },
        plugins: { [graph.id]: selection },
      },
      credentialDeployment: {
        ...f.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: [modelRequest, pluginRequest, discoveryRequest] },
        bindings: [
          {
            ...binding,
            injectionPolicy: {
              allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
            },
          },
          {
            ...plugin,
            injectionPolicy: {
              allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
            },
          },
        ],
      },
    },
  };
  // Supplying the model twice must not satisfy the two admitted bindings.
  await assert.rejects(
    f.proxy.configureDeployment(context, {
      ...configuration,
      bindings: [f.suppliedBinding, f.suppliedBinding],
    }),
    DependencyUnavailableError,
  );
  // An idle target cannot configure the optional Plugin alone if the revision requires its model.
  await assert.rejects(
    f.proxy.configureDeployment(context, {
      ...configuration,
      bindings: [
        { bindingRef: plugin.bindingRef, resolveCredential: f.suppliedBinding.resolveCredential },
      ],
    }),
    DependencyUnavailableError,
  );
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
  let pluginResolutions = 0;
  const configured = await f.proxy.configureDeployment(context, {
    ...configuration,
    bindings: [
      f.suppliedBinding,
      {
        bindingRef: plugin.bindingRef,
        resolveCredential: async () => {
          pluginResolutions++;
          return { credential: "synthetic-graph-token", version: "graph-v1" };
        },
      },
    ],
  });
  assert.deepEqual(
    configured.credentialProjections,
    [binding, plugin].map((current) => ({
      bindingRef: current.bindingRef,
      environment: current.projection.environment,
      placeholder: { kind: "runtime" },
    })),
  );
  assert.equal(f.resolutions(), 1);
  assert.equal(pluginResolutions, 1);
  assert.equal(f.state.creates.length, 2);
  assert.equal(f.state.attaches.length, 2);
  const modelName = f.state.provider!.metadata.name;
  const pluginProvider = [...f.state.additionalProviders.values()][0]!;
  const pluginName = pluginProvider.metadata.name;
  assert.notEqual(modelName, pluginName);
  assert.deepEqual(f.sandbox.spec.providers, [modelName, pluginName]);
  // An omitted admitted binding cannot be treated as withdrawn while its Provider remains attached.
  await assert.rejects(
    f.proxy.configureDeployment(context, {
      ...configuration,
      bindings: [f.suppliedBinding],
    }),
    DependencyUnavailableError,
  );
  assert.equal(f.resolutions(), 1);
  assert.deepEqual(
    f.state.creates.map((creation) => record(creation.provider).credentials),
    [
      { OPENAI_API_KEY: "synthetic-material" },
      { [plugin.projection.environment]: "synthetic-graph-token" },
    ],
  );

  // The controlled Gateway source/effective policy and supervisor receipts stand in for native readback.
  const evidence = f.observeServing();
  const modelEndpoint = (
    record(record(evidence.policy.network_policies).model).endpoints as Wire[]
  )[0]!;
  modelEndpoint.path = modelRequest.requestPolicy.path;
  evidence.rule.binaries = [{ path: modelRequest.binary }];
  const pluginEndpoint = {
    host: pluginRequest.host,
    path: "/v1.0/me/events",
    ports: [443],
    protocol: "rest",
    enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
    rules: [{ allow: { method: "GET", path: "/v1.0/me/events" } }],
    deny_rules: [{ method: "HEAD", path: "/v1.0/me/events" }],
    credential_binding: { provider: pluginName },
    provider_credentialed: true,
  };
  record(evidence.policy.network_policies).plugin = {
    name: "plugin",
    binaries: [{ path: pluginRequest.binary }],
    endpoints: [pluginEndpoint],
  };
  record(evidence.policy.network_policies).discovery = {
    name: "discovery",
    binaries: [{ path: pluginRequest.binary }],
    endpoints: [
      {
        host: pluginRequest.host,
        path: "/v1.0/$metadata",
        ports: [443],
        protocol: "rest",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        rules: [{ allow: { method: "GET", path: "/v1.0/$metadata" } }],
      },
    ],
  };
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
  const pluginStatus = structuredClone(f.state.providerStatus!);
  const receipt = record(pluginStatus.receipt);
  receipt.provider = pluginName;
  Object.assign(record(receipt.desired), {
    provider_id: pluginProvider.metadata.id,
    provider_resource_version: pluginProvider.metadata.resource_version,
  });
  f.state.additionalProviderStatuses.set(pluginName, pluginStatus);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "ready" });

  // A loaded GET without the HEAD denial also grants a method absent from admission.
  const denies = pluginEndpoint.deny_rules;
  Reflect.deleteProperty(pluginEndpoint, "deny_rules");
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  pluginEndpoint.deny_rules = denies;

  // A ready Plugin cannot establish deployment readiness after the required model has detached.
  const networks = record(evidence.policy.network_policies);
  f.sandbox.spec.providers = [pluginName];
  Reflect.deleteProperty(networks, "model");
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "pending" });
  f.sandbox.spec.providers = [modelName, pluginName];
  networks.model = evidence.rule;
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);

  // The Graph Source update leaves the separately authorized model Source untouched.
  f.proxy.bindSourceRevisionResolver(async (_sourceRef, agentId, revisionId) => {
    assert.equal(agentId, context.revision.agentId);
    assert.equal(revisionId, context.revision.id);
    return {
      revision: context.revision,
      activeBindingRefs: new Set(
        context.revision.credentialDeployment!.bindings.map(({ bindingRef }) => bindingRef),
      ),
    };
  });
  await f.proxy.notifyCredentialUpdated(
    { sourceRef: pluginSourceRef, version: "graph-v2" },
    async () => ({ credential: "synthetic-graph-token-v2", version: "graph-v2" }),
    t.signal,
  );
  const [rotation] = f.state.updates;
  assert.ok(rotation);
  assert.equal(f.state.updates.length, 1);
  const updated = record(rotation.provider);
  assert.equal(record(updated.metadata).name, pluginName);
  assert.deepEqual(updated.credentials, {
    [plugin.projection.environment]: "synthetic-graph-token-v2",
  });
  assert.deepEqual(updated.config, { oce_source_version: "graph-v2" });
  assert.deepEqual(f.state.provider!.config, { oce_source_version: "source-v1" });

  // A loaded route must use the projection for its own Source.
  pluginEndpoint.credential_binding.provider = modelName;
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  pluginEndpoint.credential_binding.provider = pluginName;
  const discoveryEndpoint = (
    record(record(evidence.policy.network_policies).discovery).endpoints as Wire[]
  )[0]!;
  discoveryEndpoint.path = "/v1.0/me/events";
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  discoveryEndpoint.path = "/v1.0/$metadata";
  Reflect.deleteProperty(record(evidence.policy.network_policies), "plugin");
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });

  // The Sandbox has withdrawn the Plugin route. Detaching its copy must leave the model attached.
  await f.proxy.removeDeployment(context, {
    targetRef: configuration.targetRef,
    bindingRefs: [plugin.bindingRef],
  });
  assert.deepEqual(f.state.routeWithdrawals, [
    { sandboxId: configuration.targetRef.sandboxId, bindingRef: plugin.bindingRef },
  ]);
  assert.deepEqual(
    f.state.detaches.map(({ provider }) => provider),
    [pluginName],
  );
  assert.deepEqual(
    f.state.deletes.map(({ name }) => name),
    [pluginName],
  );
  assert.deepEqual(f.sandbox.spec.providers, [modelName]);
  const detachRead = f.state.statusReads.at(-1)!;
  assert.equal(detachRead.provider, pluginName);
  assert.equal(f.state.detachReceipts.get(String(detachRead.receipt_id))?.provider, pluginName);
  assert.ok(f.state.profile);
  assert.equal(f.state.additionalProfiles.size, 0);

  // The Worker can configure exactly the retained authorized binding against the unchanged admission.
  const remaining = await f.proxy.configureDeployment(context, {
    ...configuration,
    bindings: [f.suppliedBinding],
  });
  assert.deepEqual(remaining.credentialProjections, [configured.credentialProjections[0]]);
  assert.deepEqual(f.sandbox.spec.providers, [modelName]);

  // Controlled source/effective policy and supervisor receipts now represent the reduced deployment.
  const reduced = f.observeServing();
  record(reduced.endpoint).path = modelRequest.requestPolicy.path;
  reduced.rule.binaries = [{ path: modelRequest.binary }];
  record(reduced.policy.network_policies).discovery = structuredClone(
    record(evidence.policy.network_policies).discovery,
  );
  f.sandbox.spec.policy = sourcePolicyFrom(reduced.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(reduced.policy);
  const admission = record(record(f.sandbox.status).configuration_admission);
  const currentProviderEnvironment = String(f.state.config!.provider_env_revision);
  const differentProviderEnvironment = String(BigInt(currentProviderEnvironment) - 1n);
  // The Provider environment is an opaque fingerprint; either numeric direction can be stale.
  admission.provider_env_revision = differentProviderEnvironment;
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "pending" });
  admission.provider_env_revision = String(BigInt(currentProviderEnvironment) + 1n);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "pending" });
  admission.provider_env_revision = "invalid";
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  admission.provider_env_revision = currentProviderEnvironment;
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "ready" });

  // The post-detach effective policy must not reopen the withdrawn path as a public route.
  const staleRule = {
    name: "stale",
    binaries: [{ path: pluginRequest.binary }],
    endpoints: [{ ...discoveryEndpoint, path: pluginEndpoint.path, rules: pluginEndpoint.rules }],
  };
  record(reduced.policy.network_policies).stale = staleRule;
  admission.provider_env_revision = differentProviderEnvironment;
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  admission.provider_env_revision = currentProviderEnvironment;

  // A retained credential route for the withdrawn Provider is never accepted as readiness.
  staleRule.endpoints = [pluginEndpoint];
  f.sandbox.spec.policy = sourcePolicyFrom(reduced.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(reduced.policy);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
});

async function fixtureWithRetainedCopy(t: TestContext) {
  const f = await fixture(t);
  await f.configure();
  const primary = f.state.provider!;
  const environment = "ALTERNATE_API_KEY";
  const name = openShellProjectedCredentialProviderName(binding.sourceRef.id, environment);
  // Represent a retained unattached copy in the Gateway inventory. No Agent admission is
  // implied for this copy, and only the attached Provider receives a serving receipt.
  await f.client.importProviderProfile(
    namespace.name,
    {
      id: name,
      displayName: "OCC credential delivery",
      category: "PROVIDER_PROFILE_CATEGORY_OTHER",
      credentials: [
        {
          name: environment,
          envVars: [environment],
          required: true,
          authStyle: "bearer",
          headerName: "authorization",
          stablePlaceholder: true,
        },
      ],
      endpoints: [],
      binaries: [],
      inferenceCapable: false,
      annotations: primary.metadata.labels,
    },
    t.signal,
  );
  await f.client.createProvider(
    {
      workspace: namespace.name,
      name,
      type: name,
      labels: primary.metadata.labels,
      credentials: { [environment]: "synthetic-material" },
      config: { oce_source_version: "source-v1" },
    },
    t.signal,
  );
  f.observeServing();
  return { f, primary, environment, name };
}

test("OpenShell Source retry updates each owned copy in workspace inventory", async (t) => {
  const { f, primary, environment, name } = await fixtureWithRetainedCopy(t);
  f.setResolvedCredential("synthetic-material-v2", "source-v2");
  await f.notify("source-v2");
  const firstReceipt = f.state.statusReads.find(({ receipt_id }) => receipt_id)?.receipt_id;
  assert.ok(firstReceipt);
  const observedUpdates = f.state.statusReads.length;
  // An Agent's explicit delivery retry does not name a saved version and can repair every copy.
  await f.notify();
  for (const updates of [f.state.updates.slice(0, 2), f.state.updates.slice(2)]) {
    assert.deepEqual(
      updates.map(({ provider: value }) => {
        const provider = record(value);
        return [record(provider.metadata).name, provider.credentials, provider.config];
      }),
      [
        [
          primary.metadata.name,
          { OPENAI_API_KEY: "synthetic-material-v2" },
          { oce_source_version: "source-v2" },
        ],
        [name, { [environment]: "synthetic-material-v2" }, { oce_source_version: "source-v2" }],
      ],
    );
  }
  const retryStatusReads = f.state.statusReads.slice(observedUpdates);
  assert.ok(retryStatusReads.length > 0);
  assert.ok(
    retryStatusReads.every(
      ({ receipt_id, provider }) =>
        receipt_id && receipt_id !== firstReceipt && provider === primary.metadata.name,
    ),
  );
});

async function fixtureWithConcurrentRotation(
  t: TestContext,
  notification: "delivered" | "pending",
) {
  const copies = await fixtureWithRetainedCopy(t);
  const { f, primary, name } = copies;
  f.setResolvedCredential("synthetic-material-v2", "source-v2");

  // Rotate after the first write, before the caller reads the next Provider.
  const getProvider = f.client.getProvider.bind(f.client);
  let rotated = false;
  t.mock.method(f.client, "getProvider", async (...args: Parameters<typeof getProvider>) => {
    if (args[1] === name && !rotated) {
      assert.equal(primary.config.oce_source_version, "source-v2");
      rotated = true;
      f.setResolvedCredential("synthetic-material-v3", "source-v3");
      if (notification === "delivered") {
        await f.notify("source-v3");
      }
    }
    return getProvider(...args);
  });
  return copies;
}

test("an older OpenShell Source push cannot roll back a newer delivery to the next Provider", async (t) => {
  for (const version of ["source-v2", undefined]) {
    await t.test(version ? "versioned notification" : "versionless repair", async (t) => {
      const { f, primary, environment, name } = await fixtureWithConcurrentRotation(t, "delivered");
      await assert.rejects(f.notify(version), OpenShellCredentialDeliveryRefusedError);
      assert.equal(primary.config.oce_source_version, "source-v3");
      assert.equal(f.state.additionalProviders.get(name)!.config.oce_source_version, "source-v3");
      assert.equal(f.state.updates.length, 3);
      assert.deepEqual(record(f.state.updates.at(-1)!.provider).credentials, {
        [environment]: "synthetic-material-v3",
      });
    });
  }
});

test("OpenShell refuses a repair that spans Source versions and a fresh repair delivers the new version", async (t) => {
  const { f, primary, environment, name } = await fixtureWithConcurrentRotation(t, "pending");
  await assert.rejects(f.notify(), OpenShellCredentialDeliveryRefusedError);
  assert.equal(f.state.updates.length, 1);
  assert.equal(primary.config.oce_source_version, "source-v2");
  assert.equal(f.state.additionalProviders.get(name)!.config.oce_source_version, "source-v1");

  await f.notify();
  assert.equal(primary.config.oce_source_version, "source-v3");
  assert.equal(f.state.additionalProviders.get(name)!.config.oce_source_version, "source-v3");
  assert.deepEqual(
    f.state.updates.slice(1).map(({ provider }) => record(provider).credentials),
    [{ OPENAI_API_KEY: "synthetic-material-v3" }, { [environment]: "synthetic-material-v3" }],
  );
});

test("staged OpenShell Proxy rejects an unsupported TokenService before resolving or mutating the Gateway", async (t) => {
  const f = await fixture(t);
  assert.throws(() => f.createProxy("unsupported/token-service"), {
    message: "OpenShell credential delivery requires a supported TokenService implementation.",
  });
});

test("staged OpenShell Proxy preserves a reconnect requirement during attachment and readiness checks", async (t) => {
  const f = await fixture(t);
  const proxy = f.createProxy("openshell/token-service");
  const rejected = new CredentialDeploymentFailedError("OAUTH_RECONNECT_REQUIRED");
  let failure: Error = rejected;
  proxy.bindNativeSourceResolver(async () => {
    throw failure;
  });

  await assert.rejects(
    proxy.configureDeployment(f.context, {
      ...configuration,
      bindings: [f.suppliedBinding],
    }),
    rejected,
  );

  // A grant can also fail after the Sandbox has attached its Provider.
  f.sandbox.spec.providers = [openShellProviderName(binding.sourceRef.id)];
  failure = new ActivationPendingError("CREDENTIAL_ACTIVATION_PENDING", "Waiting for renewal.");
  assert.deepEqual(await proxy.getDeploymentStatus(f.context, configuration), { state: "pending" });
  failure = rejected;
  assert.deepEqual(await proxy.getDeploymentStatus(f.context, configuration), {
    state: "failed",
    code: rejected.code,
  });
});

test("staged OpenShell Proxy attaches and detaches an authoritative Provider without copying it", async (t) => {
  const f = await fixture(t);
  const proxy = f.createProxy("openshell/token-service");
  const name = openShellProviderName(binding.sourceRef.id);
  const id = randomUUID();
  const provider = {
    metadata: {
      name,
      id,
      workspace: namespace.name,
      resource_version: "3",
      labels: {},
    },
    type: name,
    profile_workspace: namespace.name,
    config: {},
  };
  // TokenService verifies custody separately. This case exercises the Proxy against an
  // existing Provider and checks that Proxy cleanup leaves its owner's material in place.
  f.state.provider = provider;
  const purposes: string[] = [];
  proxy.bindNativeSourceResolver(
    async (
      source: CredentialSourceReference,
      _signal: AbortSignal,
      purpose: "delivery" | "withdrawal",
    ) => {
      assert.deepEqual(source, binding.sourceRef);
      purposes.push(purpose);
      return {
        workspace: namespace.name,
        workspaceId: "workspace-id",
        name,
        id,
        resourceVersion: "3",
        profileVersion: "1",
      };
    },
  );
  await proxy.configureDeployment(f.context, {
    ...configuration,
    bindings: [f.suppliedBinding],
  });
  assert.deepEqual(f.sandbox.spec.providers, [name]);
  f.observeServing();
  assert.deepEqual(await proxy.getDeploymentStatus(f.context, configuration), { state: "ready" });

  f.removeCredentialRoute();
  assert.ok(purposes.every((purpose) => purpose === "delivery"));
  await proxy.removeDeployment(f.context, { targetRef: configuration.targetRef });
  assert.equal(purposes.at(-1), "withdrawal");
  await proxy.retireSource(namespace, binding.sourceRef, t.signal);
  assert.deepEqual(f.sandbox.spec.providers, []);
  assert.equal(f.state.provider, provider);
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.deletes.length, 0);
});

async function verifyNativePatPolicy(t: TestContext, hostedPlugin: boolean) {
  const f = await fixture(t);
  const proxy = f.createProxy("openshell/token-service");
  const preset = resolveModelCredentialPreset({
    presetId: "codex-pat",
    configuration: { agents: { defaults: { model: "codex/model-fixture" } } },
    harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
  });
  assert.ok(preset);
  const codex = {
    ...binding,
    consumer: { kind: "model" as const, providerId: preset.providerId },
    projection: preset.projection,
  };
  const pluginId = "linear@openai-curated-remote";
  const hosted = hostedPlugin
    ? await new CodexPluginDriver().hostedAccountRequests(
        { [pluginId]: { enabled: true } },
        async () => ({
          plugins: [
            {
              id: `codex-plugin:${pluginId}`,
              name: "Linear",
              remoteId: "plugin-linear",
              tools: null,
            },
          ],
          nextCursor: null,
        }),
      )
    : [];
  const requests = [...preset.destinations, ...hosted].map(({ host, method, path }) => ({
    binary: ANY_EXECUTABLE,
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method, path },
  }));
  const allowedRequests = requests.map((request) => ({
    ...request,
    presentation: { header: "authorization" },
  }));
  const context: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      credentialSources: [
        { sourceId: codex.sourceRef.id, sourceType: "static", tokenServiceInstanceId: "tokens" },
      ],
      harnessAuth: {
        method: "credential_source",
        sourceId: codex.sourceRef.id,
      },
      credentialDeployment: {
        ...f.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: requests },
        bindings: [{ ...codex, injectionPolicy: { allowedRequests } }],
      },
    },
  };
  const name = openShellProviderName(codex.sourceRef.id);
  const id = randomUUID();
  f.state.provider = {
    metadata: { name, id, workspace: namespace.name, resource_version: "3", labels: {} },
    type: name,
    profile_workspace: namespace.name,
    config: {},
  };
  proxy.bindNativeSourceResolver(async () => ({
    workspace: namespace.name,
    workspaceId: "workspace-id",
    name,
    id,
    resourceVersion: "3",
    profileVersion: "1",
  }));
  const prepared = await proxy.configureDeployment(context, {
    ...configuration,
    bindings: [
      { bindingRef: codex.bindingRef, resolveCredential: f.suppliedBinding.resolveCredential },
    ],
  });
  assert.deepEqual(prepared.credentialProjections, [
    { bindingRef: "model", environment: "CODEX_ACCESS_TOKEN", placeholder: { kind: "runtime" } },
  ]);
  assert.deepEqual(f.sandbox.spec.providers, [name]);
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);

  // Readiness requires OpenShell's loaded exact-route policy and serving receipt for the Source.
  const evidence = f.observeServing();
  const { admitted } = stagedCredentialPolicies(
    { version: 1, network_policies: {} },
    context.revision,
    { driverId: proxy.id, implementation: "openshell", version: 1, additions: [], defaults: {} },
    undefined,
    true,
  );
  Object.assign(evidence.policy, structuredClone(admitted));
  for (const rule of Object.values(record(admitted.network_policies))) {
    assert.deepEqual(record(rule).binaries, [{ path: ANY_EXECUTABLE }]);
  }
  const endpoints = Object.values(record(evidence.policy.network_policies)).flatMap((rule) =>
    (record(rule).endpoints as Wire[]).map((endpoint) => {
      endpoint.provider_credentialed = true;
      return endpoint;
    }),
  );
  f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
  record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
  assert.deepEqual(await proxy.getDeploymentStatus(context, configuration), { state: "ready" });
  if (hostedPlugin) {
    const read = endpoints.find(({ path }) => path === "/backend-api/ps/plugins/search");
    assert.ok(read);
    assert.deepEqual(read.deny_rules, [{ method: "HEAD", path: read.path }]);
    // Refuse a hosted read that would also inject the PAT on HEAD.
    delete read.deny_rules;
    f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
    record(f.state.policyStatus!.revision).policy = sourcePolicyFrom(evidence.policy);
    assert.notEqual((await proxy.getDeploymentStatus(context, configuration)).state, "ready");
  }
  record(f.state.policyStatus!.revision).status = "POLICY_STATUS_PENDING";
  assert.deepEqual(await proxy.getDeploymentStatus(context, configuration), { state: "pending" });
}

test("OpenShell custody accepts the model-only Codex PAT policy for every process", async (t) => {
  await verifyNativePatPolicy(t, false);
});

test("OpenShell custody requires exact GET methods for selected hosted Codex plugin reads", async (t) => {
  await verifyNativePatPolicy(t, true);
});

test("OpenShell Source notification leaves an absent delivery Provider absent", async (t) => {
  const f = await fixture(t);
  await f.notify("source-v2");
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.updates.length, 0);
});

test("OpenShell Source notification refuses a version that differs from resolved custody", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.setResolvedCredential("synthetic-material-v3", "source-v3");

  await assert.rejects(f.notify("source-v2"), DependencyUnavailableError);
  assert.equal(f.state.updates.length, 0);
  assert.equal(f.state.provider!.config.oce_source_version, "source-v1");
});

test("OpenShell Source notification rejects a mismatched Source Namespace placement", async (t) => {
  const f = await fixture(t);
  const proxy = f.createProxy("occ/token-service");
  proxy.bindSourceNamespaceResolver(async () => ({ ...namespace, id: "other-namespace" }));

  // Placement must resolve the same canonical Namespace as the Source before any custody read
  // or Gateway mutation; the selected Proxy cannot treat another ready Namespace as equivalent.
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: binding.sourceRef, version: "source-v2" },
      f.suppliedBinding.resolveCredential,
      t.signal,
    ),
    DependencyUnavailableError,
  );
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.updates.length, 0);
  assert.equal(f.state.attaches.length, 0);
  assert.equal(f.state.detaches.length, 0);
});

test("OpenShell Source notification checks a Sandbox attached during resolution before updating its Provider", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.observeServing();
  const peer = addSecondSandboxTarget(f);
  let checkedPeer = false;
  f.proxy.bindSourceRevisionResolver(async (_sourceRef, agentId) => {
    if (agentId === peer.context.revision.agentId) {
      checkedPeer = true;
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    assert.equal(agentId, f.context.revision.agentId);
    return { revision: f.context.revision, activeBindingRefs: new Set([binding.bindingRef]) };
  });

  await assert.rejects(
    f.proxy.notifyCredentialUpdated(
      { sourceRef: binding.sourceRef, version: "source-v2" },
      async () => {
        peer.sandbox.spec.providers.push(f.state.provider!.metadata.name);
        return { credential: "synthetic-material-v2", version: "source-v2" };
      },
      t.signal,
    ),
    OpenShellCredentialDeliveryRefusedError,
  );
  assert.equal(checkedPeer, true);
  assert.equal(f.state.updates.length, 0);
});

test("OpenShell Source notification with recipient still checks every Sandbox attached to the shared Provider", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.observeServing();
  const peer = addSecondSandboxTarget(f);
  peer.sandbox.spec.providers.push(f.state.provider!.metadata.name);
  let checkedPeer = false;
  f.proxy.bindSourceRevisionResolver(async (_sourceRef, agentId) => {
    if (agentId === peer.context.revision.agentId) {
      checkedPeer = true;
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    assert.equal(agentId, f.context.revision.agentId);
    return { revision: f.context.revision, activeBindingRefs: new Set([binding.bindingRef]) };
  });

  // OpenShell updates a single shared Provider object under OCC custody, so recipient scoping
  // on a targeted retry must not bypass authorization checks for sibling Sandboxes attached to it.
  const resolutionsBefore = f.resolutions();
  await assert.rejects(
    f.proxy.notifyCredentialUpdated(
      {
        sourceRef: binding.sourceRef,
        recipient: {
          agentId: f.context.revision.agentId,
          revisionId: f.context.revision.id,
        },
      },
      f.suppliedBinding.resolveCredential,
      t.signal,
    ),
    OpenShellCredentialDeliveryRefusedError,
  );
  assert.equal(checkedPeer, true);
  assert.equal(f.resolutions(), resolutionsBefore);
  assert.equal(f.state.updates.length, 0);
});

test("OpenShell Source notification fails closed when sourceRevisionResolver is unbound for non-repository Sources", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.observeServing();
  const unboundProxy = f.createProxy("occ/token-service");
  unboundProxy.bindSourceNamespaceResolver(async () => namespace);
  unboundProxy.bindSourceVersionResolver(async () => "source-v2");
  let resolved = 0;
  await assert.rejects(
    unboundProxy.notifyCredentialUpdated(
      { sourceRef: binding.sourceRef, version: "source-v2" },
      async () => {
        resolved += 1;
        return { credential: "synthetic-material-v2", version: "source-v2" };
      },
      t.signal,
    ),
    OpenShellCredentialDeliveryRefusedError,
  );
  assert.equal(resolved, 0);
  assert.equal(f.state.updates.length, 0);
});

test("OpenShell Source notification updates an attached Sandbox before its first activation", async (t) => {
  const f = await fixture(t);
  await f.configure();
  // The target has never been activated: Gateway admission is still pending and no supervisor
  // can report READY yet. The idle target still receives its own UPDATE mutation receipt.
  f.sandbox.status = {
    phase: "SANDBOX_PHASE_PROVISIONING",
    configuration_activated: false,
    configuration_admission: { instance_id: randomUUID(), state: 1, policy_version: 1 },
  };
  f.setResolvedCredential("synthetic-material-v2", "source-v2");
  await f.notify("source-v2");

  assert.equal(f.state.updates.length, 1);
  assert.equal(f.state.statusReads.length, 0);
});

test("OpenShell Source notification updates an attached Provider copy and confirms its target receipt", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.observeServing();
  const profile = structuredClone(f.state.profile);
  assert.equal((f.state.profile!.credentials as Wire[])[0]!.stable_placeholder, true);

  // Simulate TokenService's authoritative Source update; this client/server fixture proves the native
  // Proxy's UpdateProvider protocol, not propagation into a live running Harness.
  f.setResolvedCredential("synthetic-material-v2", "source-v2");
  await f.notify("source-v2");

  assert.equal(f.resolutions(), 2);
  assert.equal(f.state.updates.length, 1);
  const update = record(f.state.updates[0]!.provider);
  assert.deepEqual(record(update.metadata), {
    name: f.state.provider!.metadata.name,
    resource_version: "7",
  });
  assert.deepEqual(update.credentials, { OPENAI_API_KEY: "synthetic-material-v2" });
  assert.deepEqual(update.config, { oce_source_version: "source-v2" });
  assert.deepEqual(f.state.profile, profile);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.attaches.length, 1);
  assert.equal(f.state.detaches.length, 0);
  const receiptQueries = f.state.statusReads.map((read) => read.receipt_id);
  assert.ok(receiptQueries.length >= 2);
  assert.equal(new Set(receiptQueries).size, 1);
  assert.equal(typeof receiptQueries[0], "string");
});

test("OpenShell Source notification rejects stale readiness and can retry the persisted version", async (t) => {
  for (const readiness of ["cancel-pending", "stale-ready"] as const) {
    await t.test(readiness, async (t) => {
      const f = await fixture(t);
      await f.configure();
      f.observeServing();
      f.state.updateReadiness = readiness;
      f.setResolvedCredential("synthetic-material-v2", "source-v2");

      // The Gateway has persisted v2, but its supervisor still reports the v1 environment.
      // Cancel from controlled PENDING evidence; a stale READY must also fail closed.
      if (readiness === "cancel-pending") {
        const controller = new AbortController();
        f.state.abortOnPending = () => controller.abort();
        await assert.rejects(
          f.notify("source-v2", controller.signal),
          (error: unknown) => error instanceof Error && controller.signal.aborted,
        );
      } else {
        await assert.rejects(f.notify("source-v2"), DependencyUnavailableError);
      }
      assert.equal(f.state.updates.length, 1);
      assert.equal(f.state.provider!.config.oce_source_version, "source-v2");
      assert.equal(
        record(record(f.state.providerStatus!.receipt).desired).provider_env_revision,
        "13",
      );
      assert.equal(record(f.state.providerStatus!.observed).provider_env_revision, "12");

      if (readiness === "stale-ready") {
        const provider = structuredClone(f.state.provider!);
        const failedReceiptId = record(f.state.providerStatus!.receipt).receipt_id;

        // Matching Source and Provider versions do not prove the current environment is serving.
        await assert.rejects(f.notify("source-v2"), DependencyUnavailableError);
        assert.equal(f.state.updates.length, 1);

        // The supervisor can catch up to the existing generation while the Proxy polls its receipt.
        f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_PENDING";
        f.state.updateReadiness = "converge";
        const statusReadsBeforeRetry = f.state.statusReads.length;
        await f.notify("source-v2");

        assert.equal(f.state.updates.length, 1);
        assert.equal(f.state.creates.length, 1);
        assert.deepEqual(f.state.provider, provider);
        const observation = record(f.state.providerStatus!.receipt);
        assert.equal(observation.kind, "PROVIDER_MUTATION_KIND_OBSERVE");
        assert.notEqual(observation.receipt_id, failedReceiptId);
        assert.equal(record(f.state.providerStatus!.observed).provider_env_revision, "13");
        const [initialRead, ...receiptPolls] = f.state.statusReads.slice(statusReadsBeforeRetry);
        assert.ok(initialRead);
        assert.equal(initialRead.receipt_id, undefined);
        assert.ok(receiptPolls.length > 0);
        assert.deepEqual(
          [...new Set(receiptPolls.map(({ receipt_id }) => receipt_id))],
          [observation.receipt_id],
        );
      }
    });
  }

  for (const outcome of ["admitted", "superseded", "detached", "changed", "cancelled"] as const) {
    await t.test(`delayed Sandbox admission: ${outcome}`, async (t) => {
      const f = await fixture(t);
      await f.configure();
      f.observeServing();
      f.setResolvedCredential("synthetic-material-v2", "source-v2");
      const admission = record(f.sandbox.status.configuration_admission);
      const previous = admission.provider_env_revision;
      const controller = new AbortController();

      // Keep the previous admission visible for the first Sandbox read after READY.
      // A completed operation does not guarantee that the same target is still serving.
      f.state.onNextProviderStatus = () => {
        f.state.onNextSandboxRead = () => {
          const updated = admission.provider_env_revision;
          admission.provider_env_revision = outcome === "changed" ? "99" : previous;
          f.state.onNextProviderStatus = () => {
            if (outcome === "cancelled") {
              controller.abort();
              return;
            }
            admission.provider_env_revision = updated;
            if (outcome === "superseded") {
              f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_SUPERSEDED";
            } else if (outcome === "detached") {
              f.state.detachOnNextSandboxRead = true;
            }
          };
        };
      };
      const delivery = f.notify(
        "source-v2",
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      );
      if (outcome === "admitted") {
        await delivery;
      } else if (outcome === "cancelled") {
        await assert.rejects(delivery, () => controller.signal.aborted);
      } else {
        await assert.rejects(delivery, OpenShellCredentialDeliveryRefusedError);
      }
      assert.equal(f.state.updates.length, 1);
      const receiptId = record(f.state.providerStatus!.receipt).receipt_id;
      assert.deepEqual(
        new Set(f.state.statusReads.map((read) => read.receipt_id)),
        new Set([receiptId]),
      );
    });
  }
});

test("OpenShell Source notification updates an unattached Provider after failed cleanup", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.observeServing();

  // A failed native deletion leaves the now-unattached Provider for retry. Source update must
  // still work when OpenShell omits the empty target receipt list.
  f.removeCredentialRoute();
  f.state.deleteMode = "unavailable";
  await assert.rejects(
    f.proxy.removeDeployment(f.context, { targetRef: configuration.targetRef }),
    DependencyUnavailableError,
  );
  f.state.deleteMode = "normal";
  f.setResolvedCredential("synthetic-material-v2", "source-v2");
  await f.notify("source-v2");

  assert.equal(f.resolutions(), 2);
  assert.equal(f.state.updates.length, 1);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.attaches.length, 1);
  assert.deepEqual(f.sandbox.spec.providers, []);
});

test("staged OpenShell Proxy creates a fresh Provider for the next deployment after last detach", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.observeServing();
  assert.deepEqual(await f.proxy.getDeploymentStatus(f.context, configuration), { state: "ready" });
  const originalProvider = structuredClone(f.state.provider!);

  // The Sandbox owner removes the old policy rule before target cleanup clears the last binding.
  f.removeCredentialRoute();
  await f.proxy.removeDeployment(f.context, { targetRef: configuration.targetRef });
  assert.deepEqual(f.sandbox.spec.providers, []);
  assert.equal(f.state.provider, undefined);
  const nextConfiguration = {
    targetRef: {
      ...configuration.targetRef,
      revisionId: "revision-2",
      sandboxId: "f1d7e6c5-1b2a-4c3d-8e9f-102938475620",
    },
    configurationId: "configuration-2",
  };
  const nextContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      id: nextConfiguration.targetRef.revisionId,
      revision: 2,
      configurationId: nextConfiguration.configurationId,
      configurationGeneration: 2,
      servicePrincipalId: "sp_revision_2",
    },
  } satisfies CredentialDeploymentContext;
  Object.assign(f.sandbox.metadata, {
    id: nextConfiguration.targetRef.sandboxId,
    name: "next-held-sandbox",
    resource_version: "5",
  });
  f.sandbox.metadata.labels["openclaw.dev/revision"] = nextConfiguration.targetRef.revisionId;
  f.sandbox.metadata.annotations["openclaw.dev/revision-id"] =
    nextConfiguration.targetRef.revisionId;
  f.sandbox.metadata.annotations["openclaw.dev/configuration-id"] =
    nextConfiguration.configurationId;
  f.sandbox.spec.provider_attachment_epoch = "";
  f.sandbox.spec.policy = undefined;
  f.sandbox.status = {};
  f.state.config = undefined;
  f.state.policyStatus = undefined;
  f.state.providerStatus = undefined;

  await f.proxy.configureDeployment(nextContext, {
    ...nextConfiguration,
    bindings: [f.suppliedBinding],
  });
  assert.equal(f.resolutions(), 2);
  assert.equal(f.state.creates.length, 2);
  assert.equal(f.state.updates.length, 0);
  const recreated = await f.client.getProvider(
    namespace.name,
    originalProvider.metadata.name,
    t.signal,
  );
  assert.ok(recreated);
  assert.notEqual(recreated.id, originalProvider.metadata.id);
  assert.deepEqual(f.sandbox.spec.providers, [originalProvider.metadata.name]);

  // The new target is not ready until its supervisor installs the admitted Provider environment.
  const evidence = f.observeServing();
  f.state.config!.provider_env_revision = "13";
  record(f.sandbox.status.configuration_admission).provider_env_revision = "13";
  evidence.desired.provider_env_revision = "13";
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_PENDING";
  f.state.providerStatus!.reason = "PROVIDER_READINESS_REASON_SNAPSHOT_MISMATCH";
  const readyOperation = f.state.providerStatus!.operation;
  Reflect.deleteProperty(f.state.providerStatus!, "operation");
  assert.deepEqual(await f.proxy.getDeploymentStatus(nextContext, nextConfiguration), {
    state: "pending",
  });
  assert.equal(evidence.desired.provider_resource_version, "7");
  evidence.observed.provider_env_revision = "13";
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_READY";
  f.state.providerStatus!.operation = readyOperation;
  Reflect.deleteProperty(f.state.providerStatus!, "reason");
  assert.deepEqual(await f.proxy.getDeploymentStatus(nextContext, nextConfiguration), {
    state: "ready",
  });
});

test("OpenShell keeps the existing Authorization profile when a replacement needs a different header", async (t) => {
  const f = await fixture(t);
  const deployment = f.context.revision.credentialDeployment;
  const other = {
    ...request,
    requestPolicy: { ...request.requestPolicy, path: "/v1/chat/completions" },
  };
  const first = { ...request, presentation: { header: "Authorization" } };
  const second = { ...other, presentation: { header: "x-api-key" } };
  const configure = (rules: (typeof first)[]) => {
    const revision = {
      ...f.context.revision,
      credentialDeployment: {
        ...deployment,
        networkAccessPolicy: { allowed: [request, other] },
        bindings: [{ ...binding, injectionPolicy: { allowedRequests: rules } }],
      },
    };
    return f.proxy.configureDeployment(
      { ...f.context, revision },
      { ...configuration, bindings: [f.suppliedBinding] },
    );
  };
  await configure([first, { ...second, presentation: { header: "authorization" } }]);
  assert.equal((f.state.profile!.credentials as Wire[])[0]!.header_name, "authorization");
  const profile = structuredClone(f.state.profile);
  await assert.rejects(configure([first, second]), DependencyUnavailableError);
  await assert.rejects(configure([second]), DependencyUnavailableError);
  assert.deepEqual(f.state.profile, profile);
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.updates.length, 0);
  assert.equal(f.state.attaches.length, 1);
  assert.equal(f.state.detaches.length, 0);
});

test("staged OpenShell Proxy rejects the wrong target before source resolution", async (t) => {
  const f = await fixture(t);
  const wrong = {
    ...configuration,
    targetRef: { ...configuration.targetRef, sandboxId: "other-sandbox" },
  };
  await assert.rejects(f.configure(wrong), DependencyUnavailableError);
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
});

test("staged OpenShell Proxy validates direct deployment policy and binding inputs before resolving", async (t) => {
  const f = await fixture(t);
  const deployment = f.context.revision.credentialDeployment;
  const fromRevision = (allowed: readonly DeploymentRequestMatch[]) => ({
    ...f.context,
    revision: {
      ...f.context.revision,
      credentialDeployment: { ...deployment, networkAccessPolicy: { allowed } },
    },
  });
  assert.deepEqual(await f.proxy.deployProxy(f.context), {});
  await assert.rejects(
    f.proxy.deployProxy(
      fromRevision([{ binary: request.binary, host: request.host, ports: request.ports }]),
    ),
    DependencyUnavailableError,
  );
  await assert.rejects(f.proxy.deployProxy(fromRevision([])), DependencyUnavailableError);
  await assert.rejects(
    f.proxy.configureDeployment(
      {
        ...f.context,
        revision: {
          ...f.context.revision,
          harness: { ...f.context.revision.harness, mode: "embedded" },
        },
      },
      { ...configuration, bindings: [f.suppliedBinding] },
    ),
    DependencyUnavailableError,
  );
  await assert.rejects(
    f.configure({ bindings: [{ ...f.suppliedBinding, bindingRef: "unknown" }] }),
    DependencyUnavailableError,
  );
  const foreign = {
    ...binding,
    injectionPolicy: injection,
    sourceRef: { ...binding.sourceRef, namespaceId: "other-namespace" },
  };
  await assert.rejects(
    f.proxy.configureDeployment(
      {
        ...f.context,
        revision: {
          ...f.context.revision,
          credentialDeployment: { ...deployment, bindings: [foreign] },
        },
      },
      { ...configuration, bindings: [f.suppliedBinding] },
    ),
    DependencyUnavailableError,
  );
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
});

test("staged OpenShell Proxy refuses unusable first-use resolver material before Provider creation", async (t) => {
  for (const scenario of [
    { name: "empty credential", resolved: { credential: "", version: "source-v1" } },
    { name: "missing source version", resolved: { credential: "synthetic-material" } },
  ] as const) {
    await t.test(scenario.name, async (child) => {
      const f = await fixture(child);
      let resolverCalls = 0;
      await assert.rejects(
        f.configure({
          bindings: [
            {
              bindingRef: binding.bindingRef,
              resolveCredential: async () => {
                resolverCalls++;
                return scenario.resolved;
              },
            },
          ],
        }),
        DependencyUnavailableError,
      );
      assert.equal(resolverCalls, 1);
      assert.equal(f.state.provider, undefined);
      assert.equal(f.state.creates.length, 0);
      assert.equal(f.state.attaches.length, 0);
      assert.equal(f.state.updates.length, 0);
    });
  }
});

test("staged OpenShell Proxy refuses attachment and Provider races", async (t) => {
  for (const mode of ["cas-race", "provider-race", "receipt-provider-id-mismatch"] as const) {
    await t.test(mode, async (child) => {
      const f = await fixture(child);
      f.state.attachMode = mode;
      await assert.rejects(f.configure(), DependencyUnavailableError);
      assert.equal(f.state.attaches[0]?.expected_resource_version, "5");
      assert.equal(f.resolutions(), 1);
      if (mode === "cas-race") {
        assert.equal(f.state.provider, undefined);
        assert.equal(f.state.profile, undefined);
      }
      if (mode === "receipt-provider-id-mismatch") {
        assert.equal(f.state.provider?.metadata.id, "f1d7e6c5-1b2a-4c3d-8e9f-102938475602");
        assert.equal(f.state.provider?.metadata.resource_version, "7");
      }
    });
  }
});

test("staged OpenShell Proxy refuses missing or malformed native attachment receipts", async (t) => {
  for (const mode of [
    "missing-receipt",
    "invalid-receipt-time",
    "receipt-epoch-mismatch",
  ] as const) {
    await t.test(mode, async (child) => {
      const f = await fixture(child);
      f.state.attachMode = mode;
      await assert.rejects(f.configure(), DependencyUnavailableError);
      assert.equal(f.state.attaches.length, 1);
    });
  }
});

test("staged OpenShell Proxy preserves typed admission refusals without exposing Gateway details", async (t) => {
  for (const mode of ["permission-denied", "admission-limit"] as const) {
    await t.test(mode, async (child) => {
      const f = await fixture(child);
      f.state.attachMode = mode;
      await assert.rejects(f.configure(), (error: unknown) => {
        assert.ok(error instanceof Error);
        if (mode === "admission-limit") {
          assert.ok(error instanceof OpenShellAdmissionLimitError);
        } else {
          assert.ok(error instanceof DependencyUnavailableError);
        }
        assert.doesNotMatch(String(error), /upstream-private-detail/);
        if (error.cause instanceof Error) {
          assert.doesNotMatch(String(error.cause), /upstream-private-detail/);
        }
        return true;
      });
      assert.equal(f.state.attaches.length, 1);
      if (mode === "permission-denied") {
        // Native receipt handling must not change the original serving Attach error contract.
        await assert.rejects(
          f.client.attachSandboxProvider(
            namespace.name,
            f.sandbox.metadata.name,
            String(f.state.attaches[0]!.provider),
            child.signal,
            {
              expectedResourceVersion: f.sandbox.metadata.resource_version,
              requestId: randomUUID(),
            },
          ),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal((error as Error & { code?: number }).code, grpc.status.PERMISSION_DENIED);
            assert.match(String(error), /upstream-private-detail/);
            return true;
          },
        );
      }
    });
  }
});

test("staged OpenShell Proxy refuses a Provider detached before its final target read", async (t) => {
  const f = await fixture(t);
  f.state.attachMode = "detach-race";
  await assert.rejects(f.configure(), DependencyUnavailableError);
  assert.equal(f.state.attaches.length, 1);
  assert.deepEqual(f.sandbox.spec.providers, []);
});

test("staged OpenShell Proxy refuses the returned wrong ID after an accepted same-name, same-version attachment race", async (t) => {
  const f = await fixture(t);
  f.state.attachMode = "incarnation-race";
  await assert.rejects(f.configure(), DependencyUnavailableError);
  assert.equal(f.state.attaches[0]?.expected_resource_version, "5");
  assert.equal(f.sandbox.metadata.id, "f1d7e6c5-1b2a-4c3d-8e9f-102938475603");
  assert.ok(f.state.provider);
  assert.deepEqual(f.sandbox.spec.providers, [f.state.provider.metadata.name]);
});

test("OpenShell checks the current Source after the first projected Provider becomes visible", async (t) => {
  for (const rotation of ["before resolve", "before create", "after create"] as const) {
    await t.test(rotation, async (t) => {
      const f = await fixture(t);
      const direct = {
        ...binding,
        bindingRef: `credential_source:${binding.sourceRef.id}`,
        consumer: { kind: "credential_source" as const },
        projection: { environment: "DIRECT_TOKEN" },
      };
      const context = {
        ...f.context,
        revision: {
          ...f.context.revision,
          credentialSources: [
            {
              sourceId: direct.sourceRef.id,
              sourceType: "static",
              tokenServiceInstanceId: "tokens",
            },
          ],
          credentialDeployment: {
            ...f.context.revision.credentialDeployment!,
            bindings: [{ ...direct, injectionPolicy: injection }],
          },
        },
      } satisfies CredentialDeploymentContext;
      // One Worker attempt caches the credential even if the API rotates it during creation.
      const configure = () => {
        let cached: ReturnType<typeof f.suppliedBinding.resolveCredential> | undefined;
        return f.proxy.configureDeployment(context, {
          ...configuration,
          bindings: [
            {
              bindingRef: direct.bindingRef,
              resolveCredential: () => (cached ??= f.suppliedBinding.resolveCredential()),
            },
          ],
        });
      };
      const rotate = async (version: string) => {
        f.setResolvedCredential(`synthetic-${version}`, version);
        await f.notify(version);
      };
      const create = f.client.createProvider.bind(f.client);
      let first = true;
      t.mock.method(f.client, "createProvider", async (...args: Parameters<typeof create>) => {
        if (!first) {
          return create(...args);
        }
        first = false;
        if (rotation === "before create") {
          assert.equal(f.state.provider, undefined);
          await rotate("source-v2");
        }
        const provider = await create(...args);
        if (rotation === "after create") {
          await rotate("source-v2");
        }
        return provider;
      });
      const expectedVersion = rotation === "before create" ? "source-v3" : "source-v2";
      if (rotation === "before resolve") {
        await rotate("source-v2");
      } else {
        await assert.rejects(configure(), { code: "CREDENTIAL_ACTIVATION_PENDING" });
        assert.equal(f.state.attaches.length, 0);
        assert.deepEqual(f.sandbox.spec.providers, []);
        assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
          state: "pending",
        });
        assert.equal(f.state.deletes.length, 0);
        if (rotation === "before create") {
          // Rotation missed the absent Provider. The first deployment has no active revision
          // for Agent delivery retry. A subsequent authorized Source update repairs it in place.
          await assert.rejects(configure(), { code: "CREDENTIAL_ACTIVATION_PENDING" });
          assert.equal(f.state.attaches.length, 0);
          assert.equal(f.state.deletes.length, 0);
          assert.equal(f.state.provider?.config.oce_source_version, "source-v1");
          await rotate("source-v3");
        }
        assert.equal(f.state.provider?.config.oce_source_version, expectedVersion);
        assert.equal(f.state.updates.length, 1);
      }
      await configure();
      await configure();
      assert.equal(f.state.attaches.length, 1);
      assert.equal(f.state.provider?.config.oce_source_version, expectedVersion);
      assert.equal(f.resolutions(), rotation === "before resolve" ? 1 : 2);
      assert.equal(f.state.creates.length, 1);
      f.observeServing("/v1/responses");
      assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
        state: "ready",
      });
      const lastWrite = f.state.updates.at(-1) ?? f.state.creates.at(-1);
      assert.deepEqual(record(lastWrite?.provider).credentials, {
        DIRECT_TOKEN: `synthetic-${expectedVersion}`,
      });
    });
  }
});

test("staged OpenShell Proxy refuses a stale concurrent first-use winner without attaching or repairing", async (t) => {
  const f = await fixture(t);
  f.state.createMode = "stale-winner";
  await assert.rejects(f.configure(), DependencyUnavailableError);
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.provider?.config.oce_source_version, "source-v0");
  assert.equal(f.state.attaches.length, 0);
  assert.equal(f.state.updates.length, 0);
});

test("staged OpenShell Proxy reobserves the canonical serving model policy from main", async (t) => {
  const f = await fixture(t);
  await f.configure();
  const evidence = f.observeServing();
  const endpoint = (record(record(evidence.policy.network_policies).model).endpoints as Wire[])[0]!;
  assert.equal(endpoint.path, undefined, "model path is enforced by the REST rule");
  const status = () => f.proxy.getDeploymentStatus(f.context, configuration);

  // The two Gateway reads can straddle publication of the new policy.
  const current = record(f.sandbox.status.configuration_admission);
  const previous = {
    ...current,
    policy_version: Number(current.policy_version) - 1,
    policy_hash: "c".repeat(64),
    config_revision: "10",
  };
  f.sandbox.status.configuration_admission = previous;
  const config = f.state.config!;
  f.state.config = {
    ...config,
    version: previous.policy_version,
    policy_hash: previous.policy_hash,
    config_revision: previous.config_revision,
  };
  assert.deepEqual(await status(), { state: "pending" });
  f.state.config = config;

  // Both Gateway reads now agree, but the supervisor is still on its previous policy.
  const reads = f.state.sandboxReads;
  for (let poll = 0; poll < 3; poll++) {
    assert.deepEqual(await status(), { state: "pending" });
  }
  assert.equal(f.state.sandboxReads - reads, 3, "one Sandbox read per poll");
  f.sandbox.status.configuration_admission = current;
  assert.equal(f.state.statusReads.length, 0);
  assert.deepEqual(await status(), { state: "ready" });
  assert.equal(f.state.statusReads[0]?.sandbox, f.sandbox.metadata.name);
  assert.equal(f.state.statusReads[0]?.provider, f.state.provider!.metadata.name);
  assert.equal(record(f.state.statusReads[0]?.workspace_scope).workspace, namespace.name);
  // Provider-only status asks the Gateway for a current OBSERVE receipt. The Gateway may
  // persist that receipt; this does not claim that the upstream RPC is write-free.
  assert.equal(f.state.statusReads[0]?.receipt_id, undefined);

  // The Sandbox can still list the previous instance even after the phase advances.
  // The replacement connects between the Sandbox read and the Provider observation.
  const serving = f.sandbox.status;
  for (const phase of ["SANDBOX_PHASE_STARTING", "SANDBOX_PHASE_READY"]) {
    f.sandbox.status = { ...serving, phase, main_process_instance_id: randomUUID() };
    Reflect.deleteProperty(f.sandbox.status, "main_process_started_time");
    f.state.onNextProviderStatus = () => {
      f.sandbox.metadata.resource_version = String(
        BigInt(f.sandbox.metadata.resource_version) + 1n,
      );
      f.sandbox.status = serving;
    };
    assert.deepEqual(await status(), { state: "pending" });
    assert.deepEqual(await status(), { state: "ready" });
  }

  // A stable Sandbox cannot vouch for a different process.
  f.sandbox.status = { ...serving, main_process_instance_id: randomUUID() };
  assert.deepEqual(await status(), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  f.sandbox.status = serving;

  // A restarting supervisor can have no acceptance yet, or lag a settings-only change.
  f.sandbox.status.configuration_admission = { state: 1, instance_id: current.instance_id };
  assert.deepEqual(await status(), { state: "pending" });
  const stale = { ...current, config_revision: "15" };
  f.sandbox.status.configuration_admission = stale;
  assert.deepEqual(await status(), { state: "pending" });

  // On rejection OpenShell can keep the last acceptance and attach the error to it.
  f.sandbox.status.configuration_admission = { ...stale, error: "configuration rejected" };
  assert.deepEqual(await status(), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  f.sandbox.status.configuration_admission = current;
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_PENDING";
  f.state.providerStatus!.reason = "PROVIDER_READINESS_REASON_WAITING_FOR_SUPERVISOR";
  for (const key of [
    "operation",
    "observed",
    "network_instance_id",
    "observed_time",
    "evaluated_time",
  ]) {
    Reflect.deleteProperty(f.state.providerStatus!, key);
  }
  assert.deepEqual(await status(), { state: "pending" });
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_FAILED";
  f.state.providerStatus!.reason = "PROVIDER_READINESS_REASON_CREDENTIAL_INSTALL_FAILED";
  assert.equal((await status()).state, "failed");

  // Status may read evidence, but it must not resolve material, repair, or reattach a Provider.
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.attaches.length, 1);
  assert.equal(f.state.updates.length, 0);
});

test("staged OpenShell Proxy rechecks readiness when a credential renewal lands during the check", async (t) => {
  const f = await fixture(t);
  await f.configure();
  const evidence = f.observeServing();
  const status = () => f.proxy.getDeploymentStatus(f.context, configuration);
  const refused = { state: "failed", code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED" };
  assert.deepEqual(await status(), { state: "ready" });

  const provider = f.state.provider!;
  const config = f.state.config!;
  const admission = record(f.sandbox.status.configuration_admission);
  // OpenShell updates a Provider in place: the ID stays and the resource version advances.
  const renewProvider = () => {
    provider.metadata.resource_version = String(BigInt(provider.metadata.resource_version) + 1n);
    provider.config = { oce_source_version: `renewed-${provider.metadata.resource_version}` };
  };
  // An update of any attached Provider gives the Sandbox a new Provider environment revision.
  const publishEnvironment = () => {
    config.provider_env_revision = String(BigInt(String(config.provider_env_revision)) + 1n);
  };
  // The supervisor installs that environment, and OBSERVE then names the current snapshot.
  const installEnvironment = () => {
    const revision = String(config.provider_env_revision);
    admission.provider_env_revision = revision;
    evidence.desired.provider_env_revision = revision;
    evidence.desired.provider_resource_version = provider.metadata.resource_version;
    evidence.observed.provider_env_revision = revision;
  };

  // Each case is one renewal by the control plane while this check runs. The Agent's
  // credentials are valid before and after it, so the check must run again, not refuse.

  // The renewal completes after the configuration read. OBSERVE names the newer snapshot.
  f.state.onNextProviderStatus = () => {
    renewProvider();
    publishEnvironment();
    installEnvironment();
  };
  assert.deepEqual(await status(), { state: "pending" });
  assert.deepEqual(await status(), { state: "ready" });

  // Another Provider of the same Sandbox is renewed. This Provider keeps its version.
  f.state.onNextProviderStatus = () => {
    publishEnvironment();
    installEnvironment();
  };
  assert.deepEqual(await status(), { state: "pending" });
  assert.deepEqual(await status(), { state: "ready" });

  // The renewal lands inside the status request. OpenShell recorded the OBSERVE receipt for
  // the old snapshot, finds a newer one when it evaluates the receipt, and reports SUPERSEDED.
  f.state.onNextProviderStatus = () => {
    renewProvider();
    publishEnvironment();
    f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_SUPERSEDED";
    f.state.providerStatus!.reason = "PROVIDER_READINESS_REASON_DESIRED_STATE_CHANGED";
  };
  assert.deepEqual(await status(), { state: "pending" });
  installEnvironment();
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_READY";
  Reflect.deleteProperty(f.state.providerStatus!, "reason");
  assert.deepEqual(await status(), { state: "ready" });

  // The renewal of another Provider lands while OpenShell records the OBSERVE receipt. The
  // receipt has no consistent snapshot, so OpenShell reports FAILED with withheld credentials.
  f.state.onNextProviderStatus = () => {
    publishEnvironment();
    f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_FAILED";
    f.state.providerStatus!.reason = "PROVIDER_READINESS_REASON_CREDENTIALS_WITHHELD";
  };
  assert.deepEqual(await status(), { state: "pending" });
  installEnvironment();
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_READY";
  Reflect.deleteProperty(f.state.providerStatus!, "reason");
  assert.deepEqual(await status(), { state: "ready" });

  // The renewal lands after a READY report for the old snapshot, before the last Provider read.
  f.state.onNextProviderStatus = renewProvider;
  assert.deepEqual(await status(), { state: "pending" });
  publishEnvironment();
  installEnvironment();
  assert.deepEqual(await status(), { state: "ready" });

  // A FAILED report for the snapshot read after it is about the current snapshot, so the
  // check refuses it. Here the supervisor loaded the renewed credential and could not install it.
  const failInstallation = (state: string, reason: string) => {
    installEnvironment();
    f.state.providerStatus!.state = state;
    f.state.providerStatus!.reason = reason;
    Object.assign(evidence.observed, { reason, credentials_installed: false });
  };
  const recoverInstallation = () => {
    f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_READY";
    Reflect.deleteProperty(f.state.providerStatus!, "reason");
    Reflect.deleteProperty(evidence.observed, "reason");
    evidence.observed.credentials_installed = true;
  };
  f.state.onNextProviderStatus = () => {
    renewProvider();
    publishEnvironment();
    failInstallation(
      "PROVIDER_READINESS_STATE_FAILED",
      "PROVIDER_READINESS_REASON_CREDENTIAL_INSTALL_FAILED",
    );
  };
  assert.deepEqual(await status(), refused);
  assert.deepEqual(await status(), refused);
  recoverInstallation();
  assert.deepEqual(await status(), { state: "ready" });
  // WITHHELD on the new snapshot can clear when a refresh completes. The check runs again,
  // and refuses it when nothing changed in between.
  f.state.onNextProviderStatus = () => {
    publishEnvironment();
    failInstallation(
      "PROVIDER_READINESS_STATE_WITHHELD",
      "PROVIDER_READINESS_REASON_CREDENTIAL_EXPIRED",
    );
  };
  assert.deepEqual(await status(), { state: "pending" });
  assert.deepEqual(await status(), refused);
  recoverInstallation();
  assert.deepEqual(await status(), { state: "ready" });
  // A failure that names another configuration revision is not about the new snapshot.
  f.state.onNextProviderStatus = () => {
    renewProvider();
    publishEnvironment();
    failInstallation(
      "PROVIDER_READINESS_STATE_FAILED",
      "PROVIDER_READINESS_REASON_CREDENTIAL_INSTALL_FAILED",
    );
    evidence.desired.config_revision = String(BigInt(String(config.config_revision)) - 1n);
  };
  assert.deepEqual(await status(), { state: "pending" });
  evidence.desired.config_revision = String(config.config_revision);
  recoverInstallation();
  assert.deepEqual(await status(), { state: "ready" });
  // A failure that names an older version of this Provider is not about the new snapshot.
  // OpenShell does not pair that version with the new environment: the mix isolates the check.
  f.state.onNextProviderStatus = () => {
    const version = provider.metadata.resource_version;
    renewProvider();
    publishEnvironment();
    failInstallation(
      "PROVIDER_READINESS_STATE_FAILED",
      "PROVIDER_READINESS_REASON_CREDENTIAL_INSTALL_FAILED",
    );
    evidence.desired.provider_resource_version = version;
  };
  assert.deepEqual(await status(), { state: "pending" });
  installEnvironment();
  recoverInstallation();
  assert.deepEqual(await status(), { state: "ready" });

  // A Provider replaced under the same name is not a renewal. It has another ID, and the
  // check refuses it even when the Provider environment changed with it.
  const id = provider.metadata.id;
  f.state.onNextProviderStatus = () => {
    provider.metadata.id = `${id}-replaced`;
    renewProvider();
    publishEnvironment();
  };
  assert.deepEqual(await status(), refused);
  provider.metadata.id = id;
  installEnvironment();
  assert.deepEqual(await status(), { state: "ready" });

  // Without a change to the Provider or the Sandbox configuration, a report for another
  // snapshot is not a renewal in progress. It stays a refusal on every check.
  const current = { ...evidence.desired };
  evidence.desired.provider_resource_version = String(
    BigInt(provider.metadata.resource_version) + 1n,
  );
  assert.deepEqual(await status(), refused);
  assert.deepEqual(await status(), refused);
  Object.assign(evidence.desired, current);
  const staleEnvironment = String(BigInt(String(config.provider_env_revision)) + 1n);
  evidence.desired.provider_env_revision = staleEnvironment;
  evidence.observed.provider_env_revision = staleEnvironment;
  assert.deepEqual(await status(), refused);
  Object.assign(evidence.desired, current);
  evidence.observed.provider_env_revision = current.provider_env_revision;
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_SUPERSEDED";
  f.state.providerStatus!.reason = "PROVIDER_READINESS_REASON_DESIRED_STATE_CHANGED";
  assert.deepEqual(await status(), refused);
  f.state.providerStatus!.state = "PROVIDER_READINESS_STATE_READY";
  Reflect.deleteProperty(f.state.providerStatus!, "reason");
  assert.deepEqual(await status(), { state: "ready" });

  // The status check only reads. The control plane's own renewal path writes the Provider.
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.updates.length, 0);
});

test("model-only readiness checks public Git access after Provider expansion", async (t) => {
  const f = await fixture(t);
  const defaults = { [PUBLIC_GIT_READ_RULE_NAME]: publicGitReadRule() };
  const context = {
    ...f.context,
    revision: {
      ...f.context.revision,
      sandboxPolicy: {
        driverId: "sandbox",
        implementation: "openshell",
        version: 1,
        defaults,
        additions: [],
      },
    },
  };
  await f.proxy.configureDeployment(context, {
    ...configuration,
    bindings: [f.suppliedBinding],
  });
  f.observeServing();
  const loaded = record(record(record(f.state.policyStatus!.revision).policy).network_policies);
  const effective = record(record(f.state.config!.policy).network_policies);
  Object.assign(loaded, defaults);
  Object.assign(effective, defaults);
  const status = () => f.proxy.getDeploymentStatus(context, configuration);
  assert.deepEqual(await status(), { state: "ready" });
  effective.extra = { name: "extra", endpoints: [{ host: "github.com", ports: [443] }] };
  assert.equal((await status()).state, "failed");
  Reflect.deleteProperty(effective, "extra");
  Reflect.deleteProperty(loaded, PUBLIC_GIT_READ_RULE_NAME);
  assert.equal((await status()).state, "failed");
});

// A direct Source Template may name github.com:443 (the Console accepts that host). Beside
// the public Git read default only managed Git may share it, so deployment admission
// refuses the binding with a reason the Agent's owner can act on.
test("OpenShell refuses a direct Source on github.com:443 beside public Git reads with the remedies", async (t) => {
  const installation = buildSandboxInstallation();
  Object.assign(installation.drivers, {
    token_service: { id: "occ", configuration: {} },
    credential_proxy: { id: installation.drivers.sandbox.id, implementation: "openshell" },
  });
  const runtime = await loadInstallationFile(t, installation);
  const pair = runtime?.nativeCredentialDelivery;
  assert.ok(runtime && pair?.kind === "openshell");
  const supports = installationControllerOptions(runtime).supportsCredentialDeployment!;
  assert.ok(hasPublicGitReads(pair.sandbox.admitNetworkPolicy([], 1).defaults));
  const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
  const modelRequest: DeploymentRequestMatch = {
    binary: "/usr/local/bin/codex",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  const modelBinding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source" as const, id: "cs_model", namespaceId },
    consumer: { kind: "model" as const, providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
  };
  const directBinding = {
    bindingRef: "credential_source:cs_direct_github",
    sourceRef: { kind: "credential_source" as const, id: "cs_direct_github", namespaceId },
    consumer: { kind: "credential_source" as const },
    projection: { environment: "ACME_GIT_TOKEN" },
  };
  const policy = (host: string) => {
    const direct: DeploymentRequestMatch = {
      binary: ANY_EXECUTABLE,
      host,
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/acme/**" },
    };
    const bearer = (match: DeploymentRequestMatch) => ({
      ...match,
      presentation: { header: "authorization" as const },
    });
    return {
      networkAccessPolicy: { allowed: [modelRequest, direct] },
      bindings: [
        { ...modelBinding, injectionPolicy: { allowedRequests: [bearer(modelRequest)] } },
        { ...directBinding, injectionPolicy: { allowedRequests: [bearer(direct)] } },
      ],
    } as unknown as DeploymentPolicy;
  };
  const admit = (host: string) => {
    const reasons: string[] = [];
    const supported = supports({
      sandbox: pair.sandbox,
      proxy: pair.proxy,
      policy: policy(host),
      explain: (reason) => reasons.push(reason),
    });
    return { supported, reasons };
  };
  const conflict = new OpenShellPublicGitReadConflict().message;
  assert.match(conflict, /sandboxNetworkPolicyDefaults to \[\]/);
  // The API cuts error messages at 256 characters (MESSAGE_CAP in apps/controller/src/http/errors.ts).
  assert.ok(conflict.length <= 256, `${conflict.length} characters`);
  assert.deepEqual(admit("github.com"), { supported: false, reasons: [conflict] });
  assert.deepEqual(admit("api.github.com"), { supported: true, reasons: [] });
  const defaults = pair.sandbox.admitNetworkPolicy([], 1).defaults;
  assert.throws(
    () => compileOpenShellCredentialPolicy(policy("github.com"), defaults),
    OpenShellPublicGitReadConflict,
  );
  const { [PUBLIC_GIT_READ_RULE_NAME]: _publicReads, ...withoutPublicReads } = defaults;
  assert.ok(compileOpenShellCredentialPolicy(policy("github.com"), withoutPublicReads));
});

test("staged OpenShell Proxy refuses a loaded policy outside the admitted request", async (t) => {
  const f = await fixture(t);
  await f.configure();
  type Evidence = ReturnType<typeof f.observeServing>;
  const scenarios: readonly {
    name: string;
    change: (evidence: Evidence) => void;
  }[] = [
    {
      name: "wrong destination",
      change: ({ endpoint }) => {
        endpoint.host = "other.example.test";
      },
    },
    {
      name: "wrong port",
      change: ({ endpoint }) => {
        endpoint.ports = [8443];
      },
    },
    {
      name: "wrong binary",
      change: ({ rule }) => {
        rule.binaries[0]!.path = "/usr/bin/other";
      },
    },
    {
      name: "wrong method",
      change: ({ endpoint }) => {
        endpoint.rules[0]!.allow.method = "GET";
      },
    },
    {
      name: "wrong path",
      change: ({ endpoint }) => {
        endpoint.rules[0]!.allow.path = "/v1/models";
      },
    },
    {
      name: "body substitution bypasses header placement",
      change: ({ endpoint }) => {
        Object.assign(endpoint, { request_body_credential_rewrite: true });
      },
    },
    {
      name: "WebSocket substitution bypasses header placement",
      change: ({ endpoint }) => {
        Object.assign(endpoint, { websocket_credential_rewrite: true });
      },
    },
    {
      name: "missing credential binding",
      change: ({ endpoint }) => {
        Reflect.deleteProperty(endpoint, "credential_binding");
        Reflect.deleteProperty(endpoint, "provider_credentialed");
      },
    },
    {
      name: "uninspected route with an unsupported overlapping selector",
      change: ({ policy }) => {
        record(policy.network_policies).overlap = {
          name: "overlap",
          binaries: [{ path: request.binary }],
          endpoints: [{ host: "api.*.com", ports: [443] }],
        };
      },
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const evidence = f.observeServing();
      scenario.change(evidence);
      // The Gateway and supervisor consistently report this different policy as loaded;
      // rejection must come from checking its content against the admitted request.
      const changedHash = "c".repeat(64);
      f.state.config!.policy_hash = changedHash;
      const revision = record(f.state.policyStatus!.revision);
      revision.policy_hash = "d".repeat(64);
      revision.policy = sourcePolicyFrom(evidence.policy);
      f.sandbox.spec.policy = sourcePolicyFrom(evidence.policy);
      record(f.sandbox.status.configuration_admission).policy_hash = changedHash;
      evidence.desired.policy_hash = changedHash;
      evidence.observed.policy_hash = changedHash;
      assert.equal((await f.proxy.getDeploymentStatus(f.context, configuration)).state, "failed");
    });
  }
  await t.test("policy not loaded", async () => {
    f.observeServing();
    record(f.state.policyStatus!.revision).status = "POLICY_STATUS_PENDING";
    assert.deepEqual(await f.proxy.getDeploymentStatus(f.context, configuration), {
      state: "pending",
    });
  });
  await t.test("policy history not found", async () => {
    f.observeServing();
    f.state.policyStatus = undefined;
    assert.deepEqual(await f.proxy.getDeploymentStatus(f.context, configuration), {
      state: "pending",
    });
  });
  await t.test(
    "missing last-delivered Source version still permits exact binding cleanup",
    async () => {
      // The Gateway can serve a Provider without OCC's custom delivery-version marker.
      f.state.provider!.metadata.resource_version = "8";
      f.state.provider!.config = {};
      f.observeServing();
      assert.notEqual((await f.proxy.getDeploymentStatus(f.context, configuration)).state, "ready");
      const provider = structuredClone(f.state.provider);
      f.removeCredentialRoute();
      await f.proxy.removeDeployment(f.context, {
        targetRef: configuration.targetRef,
      });
      assert.equal(f.state.detaches.length, 1);
      assert.equal(f.state.detaches[0]?.provider, provider!.metadata.name);
      assert.deepEqual(f.sandbox.spec.providers, []);
      assert.equal(f.state.provider, undefined);
      assert.equal(f.state.profile, undefined);
    },
  );
  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.updates.length, 0);
});

test("staged OpenShell Proxy removes the last target binding and its delivery copy", async (t) => {
  const f = await fixture(t);
  const unboundDeployment = {
    namespaceId: configuration.targetRef.namespaceId,
    agentId: configuration.targetRef.agentId,
    revisionId: configuration.targetRef.revisionId,
  };
  await f.proxy.removeDeployment(f.context, { unboundDeployment });
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.sandboxReads, 0);

  await f.configure();
  f.observeServing();
  assert.deepEqual(await f.proxy.getDeploymentStatus(f.context, configuration), { state: "ready" });
  const provider = structuredClone(f.state.provider);
  const remove = () =>
    f.proxy.removeDeployment(f.context, {
      targetRef: configuration.targetRef,
    });

  // Stock Gateway refuses detach while the current policy still binds this Provider.
  await assert.rejects(remove(), DependencyUnavailableError);
  assert.equal(f.state.detaches.length, 1);
  assert.deepEqual(f.sandbox.spec.providers, [provider!.metadata.name]);

  // A different target must be refused before another Workspace/name mutation.
  f.sandbox.metadata.id = "f1d7e6c5-1b2a-4c3d-8e9f-102938475603";
  await assert.rejects(remove(), DependencyUnavailableError);
  assert.equal(f.state.detaches.length, 1);
  f.sandbox.metadata.id = configuration.targetRef.sandboxId;

  f.removeCredentialRoute();
  // A same-name Provider outside this Namespace is not this binding's cleanup target.
  const currentProvider = f.state.provider!;
  currentProvider.metadata.labels["openclaw.dev/namespace-id"] = "namespace-foreign";
  currentProvider.metadata.resource_version = String(
    BigInt(currentProvider.metadata.resource_version) + 1n,
  );
  const detachesBeforeOwnershipRefusal = f.state.detaches.length;
  await assert.rejects(remove(), DependencyUnavailableError);
  assert.equal(f.state.detaches.length, detachesBeforeOwnershipRefusal);
  currentProvider.metadata.labels["openclaw.dev/namespace-id"] = namespace.id;
  currentProvider.metadata.resource_version = String(
    BigInt(currentProvider.metadata.resource_version) + 1n,
  );

  const permanentGatewayRefusal = (error: unknown) => {
    assert.ok(error instanceof SandboxGatewayUnauthorizedError);
    assert.equal(error.code, "SANDBOX_GATEWAY_UNAUTHORIZED");
    assert.equal(error.transient, false);
    assert.doesNotMatch(String(error), /upstream-private-detail/);
    return true;
  };
  // Stock Gateway hides an attached Sandbox behind NOT_FOUND after Workspace role loss.
  // GetWorkspace still returns PERMISSION_DENIED, so cleanup cannot report the binding removed.
  const detachesBeforeHiddenRoleLoss = f.state.detaches.length;
  f.state.workspaceDenied = true;
  await assert.rejects(remove(), permanentGatewayRefusal);
  assert.equal(f.state.detaches.length, detachesBeforeHiddenRoleLoss);
  assert.deepEqual(f.sandbox.spec.providers, [provider!.metadata.name]);
  f.state.workspaceDenied = false;

  f.state.detachMode = "permission-denied";
  await assert.rejects(remove(), permanentGatewayRefusal);
  assert.deepEqual(f.sandbox.spec.providers, [provider!.metadata.name]);
  f.state.detachMode = "normal";

  await remove();
  assert.equal(f.state.detaches.length, 3);
  const detached = f.state.detaches[2]!;
  assert.equal(record(detached.workspace_scope).workspace, namespace.name);
  assert.equal(detached.sandbox, f.sandbox.metadata.name);
  assert.equal(detached.provider, provider!.metadata.name);
  assert.equal(detached.expected_resource_version, undefined);
  assert.match(String(detached.request_id), /^[0-9a-f-]{36}$/);
  assert.equal(f.state.statusReads.length, 1);
  assert.deepEqual(f.sandbox.spec.providers, []);

  assert.equal(f.state.provider, undefined);
  assert.equal(f.state.profile, undefined);
  // Repeating cleanup for an absent binding or target does not resolve or recreate the copy.
  await remove();
  f.state.sandboxPresent = false;
  await remove();

  assert.equal(f.resolutions(), 1);
  assert.equal(f.state.detaches.length, 3);
  assert.equal(f.state.deletes.length, 1);
  assert.equal(f.state.profileDeletes.length, 1);
  assert.equal(f.state.updates.length, 0);
});

function managedDelivery(f: Awaited<ReturnType<typeof fixture>>, proxyId: string) {
  const sandboxOptions = openShellWorkspaceHarnessConfiguration();

  sandboxOptions.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
  const sandbox = new ManagedOpenShellSandbox(sandboxOptions, {
    id: f.proxy.id,
    implementation: f.proxy.implementation,
    backend: f.backend,
  });
  const proxy = new OpenShellCredentialProxyDriver({
    id: proxyId,
    implementation: sandbox.implementation,
    backend: f.backend,
    sandbox,
    tokenServiceImplementation: "occ/token-service",
  });
  return { sandboxOptions, sandbox, proxy };
}

test("Kubernetes Stop detaches native Git and model Providers from a retained managed Sandbox", async (t) => {
  const kubernetesNamespace = kubernetesNamespaceName(namespace.id);
  const original = openShellEndpointAddresses(["10.42.0.0/16"]);
  let inventory = original;
  const f = await fixture(t, kubernetesNamespace, namespace.id, "provider", (...args) =>
    inventory(...args),
  );
  const { sandboxOptions, sandbox, proxy } = managedDelivery(f, "openshell-delivery");
  proxy.bindSourceVersionResolver(async (source) =>
    source.id === binding.sourceRef.id ? "source-v1" : "git-v1",
  );
  const deployment = f.context.revision.credentialDeployment;
  const owner = new InstalledDriver(
    { id: proxy.id, implementation: proxy.implementation, configuration: sandboxOptions },
    { capabilities: { credential_proxy: proxy } },
  );
  const compute = new KubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
      servicePrincipalCredentials: { mode: "disabled" },
    }),
    { credentialDeliveryRegistration: owner, sandboxDriver: sandbox },
  );
  const grants = [{ repository: "fixture/repository", access: "read" }] as const;
  const gitRequests = openShellRepositoryCredentialRequests(grants);
  const git = {
    bindingRef: "repository",
    sourceRef: { kind: "credential_source", id: "cs_github", namespaceId: namespace.id },
    consumer: { kind: "repository" },
    projection: { environment: "GITHUB_TOKEN" },
  } as const;
  const baseline = {
    version: 1,
    network_policies: {
      baseline: {
        name: "baseline",
        binaries: [{ path: "/usr/bin/curl" }],
        endpoints: [{ host: "example.com", ports: [443] }],
      },
    },
  };
  const tokenServiceInstanceId = "tokens";
  const revision = {
    ...f.context.revision,
    compute: { id: compute.id, implementation: compute.implementation },
    harness: {
      ...f.context.revision.harness,
      configuration: {
        modelProvider: {
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          supportsStandaloneWebSearch: false,
        },
      },
    },
    harnessAuth: {
      method: "credential_source" as const,
      sourceId: binding.sourceRef.id,
    },
    credentialSources: [
      {
        sourceId: binding.sourceRef.id,
        sourceType: "static" as const,
        tokenServiceInstanceId,
        connectionTemplate: { id: "ct_model", version: 1 },
      },
      {
        sourceId: git.sourceRef.id,
        sourceType: "github-app-installation" as const,
        tokenServiceInstanceId,
      },
    ],
    repositoryCredentials: {
      authorization: "credential_source" as const,
      driver: { id: "repository", implementation: "github" },
      bindings: [
        {
          repositoryRef: "repository",
          profile: "github-repository",
          backendId: "github-primary",
          grant: { providerInstanceId: "github", repositoryId: "42", grantId: "repository" },
        },
      ],
    },
    sandboxPolicy: {
      driverId: sandbox.id,
      implementation: sandbox.implementation,
      version: 1 as const,
      defaults: baseline.network_policies,
      additions: [],
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants)!,
    },
    credentialDeployment: {
      ...deployment,
      driver: owner.ref,
      proxyDriverId: proxy.id,
      networkAccessPolicy: { allowed: [request, ...gitRequests] },
      bindings: [
        { ...binding, injectionPolicy: injection },
        {
          ...git,
          injectionPolicy: {
            allowedRequests: gitRequests.map((request) => ({
              ...request,
              presentation: { header: "authorization" },
            })),
          },
        },
      ],
    },
  };
  assert.ok(isNativeStagedRepositoryRevision(revision));
  Object.assign(revision.compute, { admission: compute.admitRevision(revision) });
  const context = { ...f.context, revision };
  const target = f.sandbox;
  target.metadata.name = sandbox.harnessResource(context).resourceName;
  target.metadata.annotations["openclaw.dev/managed-policy-baseline-v1"] =
    openShellPolicyBaselineDigest(baseline);
  const creation = structuredClone(baseline);
  Object.assign(creation.network_policies.baseline.endpoints[0]!, {
    allowed_ips: original("example.com"),
  });
  target.spec.policy = creation;
  f.state.policyStatus = {
    revision: { version: 1, status: "POLICY_STATUS_LOADED", policy: creation },
    active_version: 1,
  };
  await proxy.configureDeployment(context, {
    ...configuration,
    bindings: [
      f.suppliedBinding,
      {
        bindingRef: git.bindingRef,
        resolveCredential: async () => ({ credential: "synthetic-git-token", version: "git-v1" }),
      },
    ],
  });
  const providers = [...target.spec.providers];
  assert.equal(providers.length, 2);
  assert.ok(providers.every((provider) => policyUsesProvider(target.spec.policy, provider)));
  // OpenShell retains the original creation policy separately from its latest pushed policy.
  target.spec.policy = creation;
  const runtimeProvider = sandbox.gitRuntimeProviderName(revision);
  target.spec.providers.push(runtimeProvider);
  target.status.phase = "SANDBOX_PHASE_READY";

  const targetNamespace = { name: kubernetesNamespace, plane: "control" } as const;
  const k8s = createDedicatedDeployKubernetesFixture(
    {
      namespace: kubernetesNamespace,
      gatewayName: `gateway-${digest(revision.agentId)}`,
      state: createDedicatedDeployEnrollmentFixture().state,
      revision,
      sandboxDriver: sandbox,
      clock: undefined,
    },
    (save) =>
      save({
        ...compute["gatewayNamespaceManifest"]({ namespaceId: namespace.id }),
        status: { phase: "Active" },
      }),
  );
  // Resume after the Gateway drained. The retained Harness belongs to OpenShell, not a tenant Pod.
  k8s.clients.core.listNamespacedPod = async () => ({ items: [] });
  // Persist the exact target that normal staged preparation retains for Stop retries.
  assert.ok(Reflect.set(compute, "apiClients", Promise.resolve(k8s.clients)));
  await compute["credentialDeploymentTarget"](revision, targetNamespace, target.metadata.id);

  // A stricter cluster inventory blocks execution but must not strand the
  // stopped Sandbox or its Providers. Keep the retained default byte-for-byte.
  const policyTarget = { workspace: kubernetesNamespace, sandbox: target.metadata.name };
  inventory = openShellEndpointAddresses(["10.42.0.0/16", "192.168.10.0/24"]);
  await assert.rejects(f.client.getPolicyStatus(policyTarget, t.signal), /addresses differ/);
  await compute.stopRevision(revision);
  await assert.rejects(f.client.getPolicyStatus(policyTarget, t.signal), /addresses differ/);
  inventory = original;

  const stopped = await f.client.getSandbox(
    { workspace: kubernetesNamespace, name: target.metadata.name },
    t.signal,
  );
  assert.ok(stopped);
  assert.equal(stopped.id, target.metadata.id);
  assert.equal(stopped.phase, "SANDBOX_PHASE_STOPPED");
  assert.deepEqual(stopped.spec?.providers, [runtimeProvider]);
  const status = await f.client.getPolicyStatus(
    { workspace: kubernetesNamespace, sandbox: target.metadata.name },
    t.signal,
  );
  assert.equal(status.state, "POLICY_STATUS_PENDING");
  assert.equal(status.activeVersion, 0);
  assert.deepEqual(status.policy.network_policies, baseline.network_policies);
  assert.equal(await compute["credentialDeploymentTarget"](revision, targetNamespace), undefined);
});

test("staged OpenShell Proxy retains a shared copy until the last Sandbox unbinds", async (t) => {
  const f = await fixture(t);
  await f.configure();
  const original = structuredClone(f.state.provider!);
  const { sandbox: second, context: secondContext } = addSecondSandboxTarget(f);
  await f.proxy.configureDeployment(secondContext, {
    ...secondConfiguration,
    bindings: [f.suppliedBinding],
  });
  assert.equal(f.state.creates.length, 1);
  assert.deepEqual(second.spec.providers, [original.metadata.name]);

  // The native deletion guard preserves the same Provider and the other Sandbox's attachment.
  await f.proxy.removeDeployment(f.context, { targetRef: configuration.targetRef });
  assert.deepEqual(f.sandbox.spec.providers, []);
  assert.deepEqual(second.spec.providers, [original.metadata.name]);
  assert.deepEqual(f.state.provider, original);
  assert.ok(f.state.profile);
  assert.equal(f.state.profileDeletes.length, 0);
  await assert.rejects(f.proxy.retireSource(namespace, binding.sourceRef, t.signal), {
    code: grpc.status.FAILED_PRECONDITION,
    details: `provider '${original.metadata.name}' is attached to sandbox(es): ${second.metadata.name}`,
  });
  assert.deepEqual(second.spec.providers, [original.metadata.name]);

  await f.proxy.removeDeployment(secondContext, { targetRef: secondConfiguration.targetRef });
  assert.deepEqual(second.spec.providers, []);
  assert.equal(f.state.provider, undefined);
  assert.equal(f.state.profile, undefined);
});

test("failed native attachment retains a Provider still used by another Sandbox", async (t) => {
  const f = await fixture(t);
  await f.configure();
  const provider = structuredClone(f.state.provider!);
  const second = addSecondSandboxTarget(f);
  f.state.attachMode = "cas-race";
  await assert.rejects(
    f.proxy.configureDeployment(second.context, {
      ...secondConfiguration,
      bindings: [f.suppliedBinding],
    }),
    DependencyUnavailableError,
  );
  assert.equal(f.state.deletes.length, 1);
  assert.deepEqual(f.state.provider, provider);
  assert.deepEqual(f.sandbox.spec.providers, [provider.metadata.name]);
  assert.deepEqual(second.sandbox.spec.providers, []);
  assert.equal(f.state.profileDeletes.length, 0);
});

test("failed native attachment reports unconfirmed cleanup and retains the copy", async (t) => {
  const f = await fixture(t);
  f.state.attachMode = "cas-race";
  f.state.deleteMode = "unavailable";
  await assert.rejects(f.configure(), (error: unknown) => {
    assert.ok(error instanceof ComputeCleanupFailedError);
    assert.ok(error.primary instanceof DependencyUnavailableError);
    assert.equal(error.cleanupFailures.length, 1);
    assert.ok(error.cleanupFailures[0] instanceof Error);
    return true;
  });
  assert.deepEqual(f.sandbox.spec.providers, []);
  assert.ok(f.state.provider);
  assert.ok(f.state.profile);

  assert.equal(f.resolutions(), 1);
});

test("Source retirement refuses a mixed-owned Provider before deleting native resources", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.state.provider!.metadata.labels["openclaw.dev/token-service"] = "native";
  await assert.rejects(
    f.proxy.retireSource(namespace, binding.sourceRef, t.signal),
    DependencyUnavailableError,
  );
  assert.equal(f.state.deletes.length, 0);
  assert.equal(f.state.profileDeletes.length, 0);
  assert.ok(f.state.provider);
});

test("Source retirement finds a projected Profile left before Provider creation", async (t) => {
  const f = await fixture(t);
  const plugin = {
    ...binding,
    bindingRef: "plugin-api",
    consumer: { kind: "plugin" as const, pluginId: "http", requirement: "api", connection: "one" },
    projection: { environment: "PLUGIN_API_KEY" },
  };
  // First-use resolution can fail after profile import, leaving a profile without a Provider.
  await assert.rejects(
    f.proxy.configureDeployment(
      {
        ...f.context,
        revision: {
          ...f.context.revision,
          credentialDeployment: {
            ...f.context.revision.credentialDeployment,
            bindings: [{ ...plugin, injectionPolicy: injection }],
          },
        },
      },
      {
        ...configuration,
        bindings: [
          {
            bindingRef: plugin.bindingRef,
            resolveCredential: async () => {
              throw new Error("unavailable");
            },
          },
        ],
      },
    ),
    DependencyUnavailableError,
  );
  const profileId = f.state.profile?.id;
  assert.equal(typeof profileId, "string");
  assert.equal(f.state.provider, undefined);
  await f.proxy.retireSource(namespace, plugin.sourceRef, t.signal);
  assert.deepEqual(
    f.state.profileDeletes.map(({ id }) => id),
    [profileId],
  );
  assert.equal(f.state.profile, undefined);
});

test("deployment cleanup does not swallow an unrelated native failed precondition", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.state.deleteMode = "other-precondition";
  await assert.rejects(
    f.proxy.removeDeployment(f.context, { targetRef: configuration.targetRef }),
    DependencyUnavailableError,
  );
  assert.deepEqual(f.sandbox.spec.providers, []);
  assert.ok(f.state.provider);
  assert.ok(f.state.profile);
  assert.equal(f.state.profileDeletes.length, 0);
});

test("staged OpenShell Proxy reports failure when target membership cannot be confirmed", async (t) => {
  const f = await fixture(t);
  await f.configure();
  f.state.sandboxReadMode = "unavailable-after-detach";
  await assert.rejects(
    f.proxy.removeDeployment(f.context, { targetRef: configuration.targetRef }),
    DependencyUnavailableError,
  );
  assert.equal(f.state.detaches.length, 1);
  assert.deepEqual(f.sandbox.spec.providers, []);
  assert.equal(f.state.provider?.config.oce_source_version, "source-v1");
  assert.deepEqual(f.state.deletes, []);
});

// Revisions admitted before every process could use the Git routes named each Git
// executable. They must still render, read back and withdraw.
const RETAINED_GIT_EXECUTABLES = [
  "/usr/bin/git",
  "/usr/lib/git-core/git-remote-https",
  "/usr/lib/git-core/git-remote-http",
  "/usr/libexec/git-core/git-remote-https",
  "/usr/libexec/git-core/git-remote-http",
];
// Pull request creation was admitted for gh only before it moved to every process.
const RETAINED_PULL_REQUEST_EXECUTABLE = "/usr/local/bin/gh";

for (const [label, retained, publicReads] of [
  ["", false, false],
  [" for a retained revision with exact executables", true, false],
  [" beside public Git reads", false, true],
] as const) {
  test(`canonical OpenShell Proxy preserves exact Repository authority through delivery, refresh, and withdrawal${label}`, (t) =>
    checkRepositoryAuthority(t, retained, publicReads));
}

// The Worker and both GitHub App token renewal rechecks call the shared function.
test("the shared repository re-check keeps retained Git-executable revisions and refuses invalid shapes", async (t) => {
  const { grants, publish, repository, context } = await repositoryDelivery(t, true);
  const policy = context.revision.credentialDeployment!;
  const authorize = (request: DeploymentRequestMatch) => ({
    ...request,
    presentation: { header: "authorization" as const },
  });
  const git = openShellRepositoryCredentialRequests(grants);
  const approved = (
    candidate: typeof policy,
    current: readonly DeploymentRequestMatch[] = [...git, publish],
  ) => stagedRepositoryRequestsApproved(candidate, repository.bindingRef, current.map(authorize));
  const frozenAs = (
    map: (requests: readonly DeploymentRequestMatch[]) => DeploymentRequestMatch[],
  ) => {
    const nonRepoNetwork = policy.networkAccessPolicy.allowed.filter(
      ({ host }) => host !== "github.com" && host !== "api.github.com",
    );
    const repoFrozen = policy.bindings
      .find(({ bindingRef }) => bindingRef === repository.bindingRef)!
      .injectionPolicy.allowedRequests.map(
        ({ presentation: _presentation, ...request }) => request,
      );
    const nextRepo = map(repoFrozen);
    return {
      ...policy,
      networkAccessPolicy: { allowed: [...nextRepo, ...nonRepoNetwork] },
      bindings: policy.bindings.map((entry) =>
        entry.bindingRef === repository.bindingRef
          ? { ...entry, injectionPolicy: { allowedRequests: nextRepo.map(authorize) } }
          : entry,
      ),
    };
  };

  // Five Git paths for each of the five retained Git executables, plus gh pull request creation.
  const frozen = policy.bindings.find(({ bindingRef }) => bindingRef === repository.bindingRef)!
    .injectionPolicy.allowedRequests;
  assert.equal(frozen.length, 26);
  assert.ok(frozen.every(({ binary }) => binary !== ANY_EXECUTABLE));
  const retainedPublish = { ...publish, binary: RETAINED_PULL_REQUEST_EXECUTABLE };

  // Retained (5 Git executables and gh), current-Git with retained gh, and current (/**)
  // revisions pass against current /** admission, and newly eligible publication leaves an
  // existing revision without publication intact.
  assert.equal(approved(policy), true);
  assert.equal(approved(frozenAs(() => [...git, retainedPublish])), true);
  assert.equal(approved(frozenAs(() => [...git, publish])), true);
  assert.equal(
    approved(frozenAs((requests) => requests.filter(({ host }) => host === "github.com"))),
    true,
  );
  // Publication that is no longer eligible is refused.
  assert.equal(approved(policy, git), false);

  // Missing a granted Git path in either current admission or frozen policy is refused.
  const receivePack = "/fixture/write.git/git-receive-pack";
  const withoutReceivePack = (requests: readonly DeploymentRequestMatch[]) =>
    requests.filter(({ requestPolicy }) => requestPolicy?.path !== receivePack);
  assert.equal(approved(policy, withoutReceivePack([...git, publish])), false);
  assert.equal(approved(frozenAs(withoutReceivePack)), false);

  // Arbitrary Git executables, altered PR creation executables, mixed modes, duplicate exact
  // rules, missing selectors and retired network subjects are all refused.
  const withBinary = (binary: string) =>
    git.map(({ host, ports, requestPolicy }) => ({
      binary,
      host,
      ports,
      ...(requestPolicy && { requestPolicy }),
    }));
  for (const invalid of [
    [...withBinary("/bin/sh"), publish],
    // Pull request creation for any other single program, or both forms at once.
    [...git, { ...publish, binary: "/usr/bin/curl" }],
    [...git, { ...publish, binary: "/usr/bin/git" }],
    [...git, publish, retainedPublish],
    [
      {
        binary: "/usr/bin/git",
        host: git[0]!.host,
        ports: git[0]!.ports,
        ...(git[0]!.requestPolicy && { requestPolicy: git[0]!.requestPolicy }),
      },
      ...git,
      publish,
    ],
    [git[0]!, ...git, publish],
    git.map(({ host, ports, requestPolicy }) => ({
      host,
      ports,
      ...(requestPolicy && { requestPolicy }),
    })) as unknown as DeploymentRequestMatch[],
    [...git, publish].map((rule) => ({ ...rule, subject: "agent" })),
  ]) {
    assert.equal(approved(frozenAs(() => invalid)), false);
  }

  // An extra undeclared github.com route in the network policy is refused.
  assert.equal(
    approved({
      ...policy,
      networkAccessPolicy: {
        allowed: [
          {
            binary: ANY_EXECUTABLE,
            host: "github.com",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "GET", path: "/settings/profile" },
          },
          ...policy.networkAccessPolicy.allowed,
        ],
      },
    }),
    false,
  );
});

test("OpenShell repository narrowing and re-check keep retained Write revisions and enforce issue creation", async (t) => {
  const { context, repository } = await repositoryDelivery(t);
  const grants = [{ repository: "fixture/write", access: "write" }] as const;
  const git = openShellRepositoryCredentialRequests(grants);
  const retainedGit: DeploymentRequestMatch[] = RETAINED_GIT_EXECUTABLES.flatMap((binary) =>
    git.map(({ host, ports, requestPolicy }) => ({
      binary,
      host,
      ports,
      ...(requestPolicy && { requestPolicy }),
    })),
  );
  const publish = githubPullRequestCreationRequest("fixture/write");
  const retainedPublish = { ...publish, binary: RETAINED_PULL_REQUEST_EXECUTABLE };
  const issue = githubIssueCreationRequest("fixture/write");
  const authorize = (request: DeploymentRequestMatch) => ({
    ...request,
    presentation: { header: "authorization" as const },
  });
  const revisionWith = (requests: readonly DeploymentRequestMatch[]) => ({
    ...context.revision,
    sandboxPolicy: {
      ...context.revision.sandboxPolicy!,
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants)!,
    },
    credentialDeployment: {
      ...context.revision.credentialDeployment!,
      networkAccessPolicy: { allowed: [...requests] },
      bindings: [{ ...repository, injectionPolicy: { allowedRequests: requests.map(authorize) } }],
    },
  });
  const narrow = (revision: ReturnType<typeof revisionWith>) => {
    const compiled = compileOpenShellCredentialPolicy(
      revision.credentialDeployment,
      revision.sandboxPolicy.defaults,
    );
    return narrowOpenShellRepositoryRoutes(revision, compiled.credentialRoutes);
  };

  // Retained pre-any-executable Write revisions (legacy Git or /** Git, each with gh PR
  // creation and no issue creation) keep their gh route through narrowing and pass the shared
  // re-check against current /** admission when issues:write is eligible now.
  for (const [requests, routes] of [
    [[...retainedGit, retainedPublish], 16],
    [[...git, retainedPublish], 4],
  ] as const) {
    const retainedRevision = revisionWith(requests);
    const retainedNarrowed = narrow(retainedRevision);
    assert.equal(retainedNarrowed.length, routes);
    assert.equal(
      retainedNarrowed.find(({ path }) => path === publish.requestPolicy!.path)?.binary,
      RETAINED_PULL_REQUEST_EXECUTABLE,
    );
    assert.equal(
      stagedRepositoryRequestsApproved(
        retainedRevision.credentialDeployment,
        repository.bindingRef,
        [...git, publish, issue].map(authorize),
      ),
      true,
    );
  }

  // Pull request creation bound to any other single program is refused at narrowing.
  for (const binary of ["/usr/bin/curl", "/usr/bin/git"]) {
    assert.throws(
      () => narrow(revisionWith([...git, { ...publish, binary }])),
      /admitted repository credential policy is unsupported/,
    );
  }

  // Current /** Git + /** Issue Creation revision (with or without PR creation) passes route
  // narrowing and re-check when issues:write is eligible, and fails re-check if revoked.
  for (const requests of [
    [...git, issue],
    [...git, publish, issue],
  ] as const) {
    const currentRevision = revisionWith(requests);
    const narrowed = narrow(currentRevision);
    assert.equal(narrowed.length, requests.length);
    const issueRoute = narrowed.find(({ path }) => path === issue.requestPolicy!.path);
    assert.equal(issueRoute?.binary, ANY_EXECUTABLE);
    if (requests.includes(publish)) {
      // New revisions render pull request creation for every process, like issue creation.
      assert.equal(
        narrowed.find(({ path }) => path === publish.requestPolicy!.path)?.binary,
        ANY_EXECUTABLE,
      );
    }
    assert.throws(
      () =>
        narrowOpenShellRepositoryRoutes(currentRevision, [
          { ...issueRoute!, binary: "/usr/local/bin/gh" },
        ]),
      /repository route differs from its admitted grant/,
    );
    assert.equal(
      stagedRepositoryRequestsApproved(
        currentRevision.credentialDeployment,
        repository.bindingRef,
        [...git, publish, issue].map(authorize),
      ),
      true,
    );
    assert.equal(
      stagedRepositoryRequestsApproved(
        currentRevision.credentialDeployment,
        repository.bindingRef,
        [...git, publish].map(authorize),
      ),
      false,
    );
  }
});

function authenticatedMetadata(repository: string) {
  return metadataPaths(repository).map((path) => ({
    binary: ANY_EXECUTABLE,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path },
    presentation: { header: "authorization" },
  }));
}

function repositoryDefaults(publicReads: boolean) {
  return {
    baseline: {
      name: "baseline",
      binaries: [{ path: "/usr/bin/curl" }],
      endpoints: [{ host: "example.com", ports: [443] }],
    },
    ...(publicReads && { [PUBLIC_GIT_READ_RULE_NAME]: publicGitReadRule() }),
  };
}

async function repositoryDelivery(t: TestContext, retained = false, publicReads = false) {
  const f = await fixture(t);
  const grants = [
    { repository: "fixture/repository", access: "read" },
    { repository: "fixture/write", access: "write" },
  ] as const;
  const gitRequests = openShellRepositoryCredentialRequests(grants);
  // Current admission renders publication for every process; a retained revision froze gh.
  const publish: DeploymentRequestMatch = githubPullRequestCreationRequest("fixture/write");
  assert.equal(publish.binary, ANY_EXECUTABLE);
  const requests: DeploymentRequestMatch[] = [
    ...(retained
      ? RETAINED_GIT_EXECUTABLES.flatMap((binary) =>
          gitRequests.map(({ host, ports, requestPolicy }) => ({
            binary,
            host,
            ports,
            ...(requestPolicy && { requestPolicy }),
          })),
        )
      : gitRequests),
    retained ? { ...publish, binary: RETAINED_PULL_REQUEST_EXECUTABLE } : publish,
  ];
  // One request per Git path, for every process in the Sandbox.
  assert.equal(gitRequests.length, 5);
  assert.ok(gitRequests.every(({ binary }) => binary === ANY_EXECUTABLE));
  const repository = {
    bindingRef: "repository",
    sourceRef: { kind: "credential_source", id: "cs_github", namespaceId: namespace.id },
    consumer: { kind: "repository" },
    projection: { environment: "GITHUB_TOKEN" },
  } as const;
  f.sourceVersions.set(repository.sourceRef.id, "github-v1");
  const repositoryInjection = {
    allowedRequests: requests.map((request) => ({
      ...request,
      presentation: { header: "authorization" },
    })),
  };
  const optionalPlugin = {
    bindingRef: "graph-default",
    sourceRef: { kind: "credential_source", id: "cs_graph", namespaceId: namespace.id },
    consumer: {
      kind: "plugin",
      pluginId: "occ-plugin:microsoft-graph@1.0.1",
      requirement: "account",
      connection: "default",
    },
    projection: { environment: "MICROSOFT_GRAPH_TOKEN" },
  } as const;
  const pluginRequest: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "graph.microsoft.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/v1.0/me/messages" },
  };
  const pluginInjection = {
    allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
  };
  const defaults = repositoryDefaults(publicReads);
  const baseline = { version: 1, network_policies: defaults };
  const policy = admitRepositoryNetworkPolicy(grants, grants)!;
  const context: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      sandboxPolicy: {
        driverId: "sandbox",
        implementation: "openshell",
        version: 1,
        defaults,
        additions: [],
        repositoryNetworkPolicy: policy,
      },
      credentialDeployment: {
        ...f.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: [...requests, pluginRequest] },
        bindings: [
          { ...repository, injectionPolicy: repositoryInjection },
          { ...optionalPlugin, injectionPolicy: pluginInjection },
        ],
      },
    },
  };
  f.sandbox.spec.policy = structuredClone(baseline);
  f.state.policyStatus = {
    revision: { version: 1, status: "POLICY_STATUS_PENDING", policy: baseline },
    active_version: 0,
  };
  let resolutions = 0;
  const input = {
    ...configuration,
    // The revision retains both bindings, but Worker omits the withdrawn Plugin.
    bindings: [
      {
        bindingRef: repository.bindingRef,
        resolveCredential: async () => {
          resolutions++;
          return { credential: "synthetic-github-token", version: "github-v1" };
        },
      },
    ],
  };
  return {
    f,
    grants,
    publish,
    requests,
    repository: { ...repository, injectionPolicy: repositoryInjection },
    optionalPlugin,
    pluginRequest,
    pluginInjection,
    baseline,
    context,
    input,
    resolutions: () => resolutions,
  };
}

// Reopen a loaded policy under a different Installation. Use the real gateway
// encoder for the old limits and a separate client for the changed inventory.
async function changedOpenShellInventory(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const client = (excluded: string[]) => {
    const gateway = new GrpcOpenShellGatewayClient({
      endpoint: f.endpoint,
      sandboxAddresses: openShellEndpointAddresses(excluded),
    });
    t.after(() => gateway.close());
    return gateway;
  };
  const original = client(["10.42.0.0/16", "192.168.10.0/24"]);
  const changed = client(["10.42.0.0/16"]);
  const { workspace, name, resource_version } = f.sandbox.metadata;
  const request = { workspace, sandbox: name };
  const { policy } = await f.client.getPolicyStatus(request, t.signal);
  await original.updatePolicy(
    { ...request, policy, expectedResourceVersion: resource_version, requestId: randomUUID() },
    t.signal,
  );
  await assert.rejects(changed.getPolicyStatus(request, t.signal), /addresses differ/);
  const backend = {
    ...f.backend,
    client: new OpenShellGateway({ serviceName: "openshell" }, { gatewayClient: changed }),
  };
  return {
    ...managedDelivery({ ...f, backend }, f.proxy.id),
    async retained() {
      // Withdrawal cannot grant access to addresses that are no longer excluded.
      await assert.rejects(changed.getPolicyStatus(request, t.signal), /addresses differ/);
      return (await original.getPolicyStatus(request, t.signal)).policy;
    },
  };
}

for (const publicReads of [true, false]) {
  test(`managed replacement turns public Git reads ${publicReads ? "on" : "off"} through delivery, renewal and withdrawal`, async (t) => {
    const { f, context, input, repository, baseline, resolutions } = await repositoryDelivery(
      t,
      false,
      publicReads,
    );
    const { sandbox, proxy } = managedDelivery(f, f.proxy.id);
    proxy.bindSourceNamespaceResolver(async () => context.namespace);
    proxy.bindSourceVersionResolver(async () => f.sourceVersions.get(repository.sourceRef.id)!);
    proxy.bindSourceRevisionResolver(async () => ({
      revision: context.revision,
      activeBindingRefs: new Set([repository.bindingRef]),
    }));

    // A stopped workload replacement updates the revision annotation and loaded
    // policy. The stable Sandbox still reports its first revision in spec.policy.
    const creation = { version: 1, network_policies: repositoryDefaults(!publicReads) };
    f.sandbox.metadata.name = sandbox.harnessResource(context).resourceName;
    f.sandbox.metadata.annotations["openclaw.dev/managed-policy-baseline-v1"] =
      openShellPolicyBaselineDigest(baseline);
    f.sandbox.spec.policy = creation;
    const status = f.state.policyStatus!;
    status.active_version = 2;
    const revision = record(status.revision);
    Object.assign(revision, { version: 2, status: "POLICY_STATUS_LOADED" });

    // An unrelated fixed route in the live policy must not become a trusted default.
    const extra = { ...baseline.network_policies.baseline, name: "extra" };
    revision.policy = { ...baseline, network_policies: { ...baseline.network_policies, extra } };
    await assert.rejects(
      proxy.configureDeployment(context, input),
      OpenShellCredentialDeliveryRefusedError,
    );
    assert.equal(resolutions(), 0);
    revision.policy = baseline;
    // Refuse a replacement that changes the digest between the target reads.
    f.state.onNextSandboxRead = () => {
      f.state.onNextSandboxRead = () => {
        f.sandbox.metadata.annotations["openclaw.dev/managed-policy-baseline-v1"] =
          openShellPolicyBaselineDigest(creation);
      };
    };
    await assert.rejects(
      proxy.configureDeployment(context, input),
      OpenShellCredentialDeliveryRefusedError,
    );
    assert.equal(resolutions(), 0);
    f.sandbox.metadata.annotations["openclaw.dev/managed-policy-baseline-v1"] =
      openShellPolicyBaselineDigest(baseline);
    await proxy.configureDeployment(context, input);
    observeConfiguredPolicy(f, creation);
    await proxy.configureDeployment(context, input);
    assert.equal(resolutions(), 1);
    assert.deepEqual(await proxy.getDeploymentStatus(context, configuration), { state: "ready" });

    f.sourceVersions.set(repository.sourceRef.id, "github-v2");
    await proxy.notifyCredentialUpdated(
      { sourceRef: repository.sourceRef, version: "github-v2" },
      async () => ({ credential: "synthetic-renewal", version: "github-v2" }),
      t.signal,
    );
    assert.equal(f.state.provider!.config.oce_source_version, "github-v2");
    const changed = await changedOpenShellInventory(t, f);
    const remove = () =>
      changed.proxy.removeDeployment(context, {
        targetRef: configuration.targetRef,
        bindingRefs: [repository.bindingRef],
      });
    if (publicReads) {
      // A widened effective readback blocks detach, even after a successful CAS.
      f.state.policyUpdateReadback = "widened-addresses";
      const detaches = f.state.detaches.length;
      await assert.rejects(remove(), DependencyUnavailableError);
      assert.equal(f.state.detaches.length, detaches);
      f.state.policyUpdateReadback = "normal";
      // The supervisor converges to the stored policy before the retry.
      f.state.config!.policy = structuredClone(record(f.state.policyStatus!.revision).policy);
    }
    await remove();
    assert.deepEqual(f.sandbox.spec.providers, []);
    assert.deepEqual(await changed.retained(), baseline);
  });
}

async function nativeRepositoryDelivery(t: TestContext, publicReads = false) {
  const delivery = await repositoryDelivery(t, false, publicReads);
  const { f, repository, optionalPlugin } = delivery;
  const proxy = f.createProxy("openshell/token-service");

  // These Providers already belong to the Source owner.
  for (const binding of [repository, optionalPlugin]) {
    const name = openShellProviderName(binding.sourceRef.id);
    const provider = {
      metadata: {
        name,
        id: randomUUID(),
        workspace: namespace.name,
        resource_version: "3",
        labels: {},
      },
      type: name,
      profile_workspace: namespace.name,
      config: {},
    };
    f.state.additionalProviders.set(name, provider);
  }
  proxy.bindNativeSourceResolver(async (ref: CredentialSourceReference) => {
    const name = openShellProviderName(ref.id);
    const { metadata } = f.state.additionalProviders.get(name)!;
    return {
      name,
      id: metadata.id,
      workspace: namespace.name,
      workspaceId: "workspace-id",
      resourceVersion: metadata.resource_version,
      profileVersion: "1",
    };
  });
  assert.ok(f.state.policyStatus);
  const initial = record(f.state.policyStatus.revision);
  initial.status = "POLICY_STATUS_LOADED";
  f.state.policyStatus.active_version = 1;
  return { ...delivery, proxy };
}

test("withdrawStagedCredentialRoute succeeds for a non-repo binding when public Git reads and a managed GitHub route coexist in effective policy", async (t) => {
  const f = await fixture(t);
  const { sandbox } = managedDelivery(f, f.proxy.id);
  const pluginSourceId = "cs_00000000-0000-4000-8000-000000000077";
  const pluginBinding: BindingTarget = {
    bindingRef: "graph-default",
    sourceRef: { ...binding.sourceRef, id: pluginSourceId },
    consumer: {
      kind: "plugin",
      pluginId: "occ-plugin:microsoft-graph@1.0.1",
      requirement: "account",
      connection: "default",
    },
    projection: { environment: "MICROSOFT_GRAPH_TOKEN" },
  };
  const pluginRequest: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "graph.microsoft.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/v1.0/me/messages" },
  };
  const defaults = repositoryDefaults(true);
  const baseline = { version: 1, network_policies: defaults };
  const withdrawContext: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      sandboxDriverId: sandbox.id,
      sandboxPolicy: {
        driverId: sandbox.id,
        implementation: "openshell",
        version: 1,
        defaults,
        additions: [],
      },
      credentialDeployment: {
        ...f.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: [request, pluginRequest] },
        bindings: [
          { ...binding, injectionPolicy: injection },
          {
            ...pluginBinding,
            injectionPolicy: {
              allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
            },
          },
        ],
      },
    },
  };
  f.sandbox.metadata.name = sandbox.harnessResource(withdrawContext).resourceName;
  f.sandbox.metadata.annotations["openclaw.dev/managed-policy-baseline-v1"] =
    openShellPolicyBaselineDigest(baseline);
  f.sandbox.spec.policy = structuredClone(baseline);
  f.sandbox.spec.providers = [
    openShellProviderName(binding.sourceRef.id),
    openShellProjectedCredentialProviderName(pluginBinding.sourceRef.id, "MICROSOFT_GRAPH_TOKEN"),
  ];
  const { admitted } = stagedCredentialPolicies(
    baseline,
    withdrawContext.revision,
    withdrawContext.revision.sandboxPolicy!,
    undefined,
    false,
  );
  const loadedPolicy = structuredClone(admitted);
  f.state.policyStatus = {
    active_version: 1,
    revision: { version: 1, status: "POLICY_STATUS_LOADED", policy: loadedPolicy },
  };
  const managedGithubRule = {
    name: "oce-cred-managed-github",
    binaries: [{ path: "/**" }],
    endpoints: [
      {
        host: "github.com",
        ports: [443],
        protocol: "rest",
        path: "/fixture/write.git/info/refs",
        credential_binding: { provider: "oce-cred-managed-github" },
        provider_credentialed: true,
      },
    ],
  };
  f.state.config = {
    workspace: namespace.name,
    version: 1,
    configuration_admitted: true,
    policy: structuredClone(loadedPolicy),
  };
  const originalUpdate = f.state.policyUpdates;
  await sandbox.withdrawStagedCredentialRoute(
    withdrawContext,
    f.sandbox.metadata.id,
    pluginBinding.bindingRef,
  );
  // Repeat idempotent withdrawal while effective policy also carries an active
  // managed GitHub repository rule alongside oce-public-git-reads.
  record(record(f.state.config!.policy).network_policies)["oce-cred-managed-github"] =
    managedGithubRule;
  await sandbox.withdrawStagedCredentialRoute(
    withdrawContext,
    f.sandbox.metadata.id,
    pluginBinding.bindingRef,
  );
  assert.equal(originalUpdate.length, 1);
  const remaining = record(record(record(f.state.policyStatus!.revision).policy).network_policies);
  assert.deepEqual(remaining[PUBLIC_GIT_READ_RULE_NAME], publicGitReadRule());
  const pluginEndpoints = Object.values(remaining)
    .flatMap((rule) => (record(rule).endpoints as Wire[] | undefined) ?? [])
    .filter((endpoint) => endpoint.host === "graph.microsoft.com");
  assert.deepEqual(pluginEndpoints, []);

  // Repeat the original withdrawal on a second Gateway with real address
  // filters. A new Installation may have fewer exclusions than this revision.
  const previous = await fixture(t);
  previous.sandbox.metadata = structuredClone(f.sandbox.metadata);
  previous.sandbox.spec.providers = [...f.sandbox.spec.providers];
  previous.state.policyStatus = {
    active_version: 1,
    revision: { version: 1, status: "POLICY_STATUS_LOADED", policy: loadedPolicy },
  };
  previous.state.config = {
    workspace: namespace.name,
    version: 1,
    configuration_admitted: true,
    policy: structuredClone(loadedPolicy),
  };
  const changed = await changedOpenShellInventory(t, previous);
  const remove = () =>
    changed.sandbox.withdrawStagedCredentialRoute(
      withdrawContext,
      previous.sandbox.metadata.id,
      pluginBinding.bindingRef,
    );
  const current = record(record(previous.state.policyStatus.revision).policy);
  const fixed = record(record(current.network_policies).baseline);
  const endpoint = (fixed.endpoints as Wire[])[0]!;
  const approved = endpoint.allowed_ips;
  assert.ok(Array.isArray(approved));
  // A missing address guard, a protected range or a different live set cannot
  // be copied into a reduction. The last case adds an otherwise routable range.
  const writes = previous.state.policyUpdates.length;
  for (const invalid of [[], ["0.0.0.0/0"], [...approved, "192.168.10.0/24"]]) {
    endpoint.allowed_ips = invalid;
    await assert.rejects(remove(), /OpenShell|address/);
    assert.equal(previous.state.policyUpdates.length, writes);
  }
  endpoint.allowed_ips = approved;
  await remove();
  assert.deepEqual((await changed.retained()).network_policies, remaining);
});

test("the OpenShell Proxy binds Git and PR routes to the native GitHub Provider without reading a token", async (t) => {
  const { f, proxy, repository, optionalPlugin, pluginInjection, context, input, resolutions } =
    await nativeRepositoryDelivery(t);
  // Keep the plugin attached too, so composing the repository policy must preserve its native name.
  const configured = await proxy.configureDeployment(context, {
    ...input,
    bindings: [
      ...input.bindings,
      {
        bindingRef: optionalPlugin.bindingRef,
        resolveCredential: f.suppliedBinding.resolveCredential,
      },
    ],
  });
  assert.equal(resolutions(), 0);
  assert.equal(f.resolutions(), 0);
  assert.equal(f.state.creates.length, 0);
  const git = openShellProviderName(repository.sourceRef.id);
  const plugin = openShellProviderName(optionalPlugin.sourceRef.id);
  assert.deepEqual(f.sandbox.spec.providers, [git, plugin]);
  assert.deepEqual(configured.credentialProjections[0], {
    bindingRef: "repository",
    environment: "GITHUB_TOKEN",
    placeholder: { kind: "runtime" },
  });
  const endpoints = Object.values(record(f.sandbox.spec.policy!.network_policies)).flatMap(
    (rule) => record(rule).endpoints as Wire[],
  );
  const forHost = (host: string) => endpoints.filter((endpoint) => endpoint.host === host);
  const github = forHost("github.com");
  assert.ok(github.length > 0);
  assert.ok(github.every((endpoint) => record(endpoint.credential_binding).provider === git));
  assert.ok(
    !github.some((endpoint) => endpoint.path === "/fixture/repository.git/git-receive-pack"),
  );
  assert.deepEqual(
    forHost("api.github.com").map((endpoint) => [
      endpoint.path,
      record(endpoint.credential_binding).provider,
    ]),
    [["/repos/fixture/write/pulls", git]],
  );
  const [graph] = forHost(pluginInjection.allowedRequests[0]!.host);
  assert.ok(graph);
  assert.equal(record(graph.credential_binding).provider, plugin);

  // Model a Sandbox that predates explicit Plugin HEAD denials. Withdrawing Git
  // must also narrow the retained read, without detaching the Graph Provider.
  Reflect.deleteProperty(graph, "deny_rules");
  f.state.config = { workspace: namespace.name };
  await proxy.removeDeployment(context, {
    targetRef: configuration.targetRef,
    bindingRefs: [repository.bindingRef],
  });
  assert.deepEqual(f.sandbox.spec.providers, [plugin]);
  const remaining = Object.values(record(record(f.state.config.policy).network_policies))
    .flatMap((rule) => record(rule).endpoints as Wire[])
    .filter((endpoint) => endpoint.credential_binding);
  assert.deepEqual(
    remaining.map((endpoint) => record(endpoint.credential_binding).provider),
    [plugin],
  );
  assert.deepEqual(remaining[0]!.deny_rules, [{ method: "HEAD", path: "/v1.0/me/messages" }]);
});

test("OpenShell requires Git and pull request endpoint paths to match the admitted route", async (t) => {
  const { publish, repository, context } = await repositoryDelivery(t);
  // The endpoint written to OpenShell must agree with the admitted POST, even
  // when the inner method and path already match.
  assert.ok(publish.binary);
  const publicationPath = publish.requestPolicy!.path;
  const publicationRoute = {
    binding: repository,
    provider: "fixture-provider",
    binary: publish.binary,
    host: publish.host,
    port: 443,
    protocol: "rest" as const,
    path: publicationPath,
    endpointPath: publicationPath,
    rules: [{ allow: { method: "POST", path: publicationPath } }],
  };
  assert.deepEqual(narrowOpenShellRepositoryRoutes(context.revision, [publicationRoute]), [
    publicationRoute,
  ]);
  // A revision admitted for every process cannot render the route for one program instead.
  assert.equal(publicationRoute.binary, ANY_EXECUTABLE);
  assert.throws(
    () =>
      narrowOpenShellRepositoryRoutes(context.revision, [
        { ...publicationRoute, binary: RETAINED_PULL_REQUEST_EXECUTABLE },
      ]),
    /repository route differs from its admitted grant/,
  );
  for (const endpointPath of [undefined, "/repos/fixture/write/**", "/repos/fixture/other/pulls"]) {
    const mismatch = { ...publicationRoute };
    if (endpointPath === undefined) {
      Reflect.deleteProperty(mismatch, "endpointPath");
    } else {
      mismatch.endpointPath = endpointPath;
    }
    for (const routes of [[mismatch], [publicationRoute, mismatch]]) {
      assert.throws(
        () => narrowOpenShellRepositoryRoutes(context.revision, routes),
        /repository route differs from its admitted grant/,
      );
    }
  }
  // Git smart-HTTP routes must also match their admitted endpointPath, not omit,
  // wildcard, or redirect it to another repository.
  for (const { method, gitPath, wildcardPath, otherPath } of [
    {
      method: "GET",
      gitPath: "/fixture/write.git/info/refs",
      wildcardPath: "/fixture/write.git/**",
      otherPath: "/fixture/other.git/info/refs",
    },
    {
      method: "POST",
      gitPath: "/fixture/write.git/git-upload-pack",
      wildcardPath: "/fixture/write.git/**",
      otherPath: "/fixture/other.git/git-upload-pack",
    },
    {
      method: "POST",
      gitPath: "/fixture/write.git/git-receive-pack",
      wildcardPath: "/fixture/write.git/**",
      otherPath: "/fixture/other.git/git-receive-pack",
    },
  ]) {
    const gitRoute = {
      binding: repository,
      provider: "fixture-provider",
      binary: "/usr/bin/git",
      host: "github.com",
      port: 443,
      protocol: "rest" as const,
      path: gitPath,
      endpointPath: gitPath,
      rules: [{ allow: { method, path: gitPath } }],
    };
    const [narrowedGitRoute] = narrowOpenShellRepositoryRoutes(context.revision, [gitRoute]);
    assert.equal(narrowedGitRoute?.endpointPath, gitPath);
    assert.throws(
      () => narrowOpenShellRepositoryRoutes(context.revision, [{ ...gitRoute, binary: "/bin/sh" }]),
      /repository route differs from its admitted grant/,
    );
    for (const endpointPath of [undefined, wildcardPath, otherPath]) {
      const mismatch = { ...gitRoute };
      if (endpointPath === undefined) {
        Reflect.deleteProperty(mismatch, "endpointPath");
      } else {
        mismatch.endpointPath = endpointPath;
      }
      for (const routes of [[mismatch], [gitRoute, mismatch]]) {
        assert.throws(
          () => narrowOpenShellRepositoryRoutes(context.revision, routes),
          /repository route differs from its admitted grant/,
        );
      }
    }
  }
});

async function checkRepositoryAuthority(t: TestContext, retained: boolean, publicReads: boolean) {
  const {
    f,
    grants,
    publish,
    requests,
    repository,
    optionalPlugin,
    pluginRequest,
    pluginInjection,
    baseline,
    context,
    input,
    resolutions,
  } = await repositoryDelivery(t, retained, publicReads);
  // A generic allow at the same GitHub destination would bypass the saved Repo grant.
  const overlapping = {
    ...context,
    revision: {
      ...context.revision,
      sandboxPolicy: {
        ...context.revision.sandboxPolicy!,
        additions: [
          {
            id: "bypass",
            binary: "/usr/bin/git",
            host: "github.com",
            ports: [{ from: 443, to: 443 }],
          },
        ],
      },
    },
  };
  await assert.rejects(f.proxy.configureDeployment(overlapping, input), DependencyUnavailableError);
  // Even a matching network and injection request cannot add publication to a Read repository.
  const readPublish = {
    ...publish,
    requestPolicy: {
      type: "http" as const,
      method: "POST",
      path: "/repos/fixture/repository/pulls",
    },
  };
  const readRequests = [...requests.slice(0, -1), readPublish];
  const readBindings = [
    {
      ...repository,
      injectionPolicy: {
        allowedRequests: readRequests.map((request) => ({
          ...request,
          presentation: { header: "authorization" },
        })),
      },
    },
    { ...optionalPlugin, injectionPolicy: pluginInjection },
  ];
  await assert.rejects(
    f.proxy.configureDeployment(
      {
        ...context,
        revision: {
          ...context.revision,
          credentialDeployment: {
            ...context.revision.credentialDeployment!,
            networkAccessPolicy: { allowed: [...readRequests, pluginRequest] },
            bindings: readBindings,
          },
        },
      },
      input,
    ),
    DependencyUnavailableError,
  );
  // A Git request for a repository without a grant is refused, whichever process may use it.
  const ungranted: DeploymentRequestMatch = {
    binary: retained ? "/usr/bin/git" : ANY_EXECUTABLE,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/fixture/other.git/git-upload-pack" },
  };
  const refuses = (allowed: readonly DeploymentRequestMatch[]) => {
    const bindings = [
      {
        ...repository,
        injectionPolicy: {
          allowedRequests: allowed.map((request) => ({
            ...request,
            presentation: { header: "authorization" },
          })),
        },
      },
      { ...optionalPlugin, injectionPolicy: pluginInjection },
    ];
    return assert.rejects(
      f.proxy.configureDeployment(
        {
          ...context,
          revision: {
            ...context.revision,
            credentialDeployment: {
              ...context.revision.credentialDeployment!,
              networkAccessPolicy: { allowed: [...allowed, pluginRequest] },
              bindings,
            },
          },
        },
        input,
      ),
      DependencyUnavailableError,
    );
  };
  await refuses([...requests, ungranted]);
  // A frozen list without one granted Git path still compiles; the destination list refuses it.
  await refuses(
    requests.filter(
      ({ requestPolicy }) => requestPolicy?.path !== "/fixture/write.git/git-upload-pack",
    ),
  );
  const configure = () => f.proxy.configureDeployment(context, input);
  const pending = { name: ActivationPendingError.name, code: "CREDENTIAL_ACTIVATION_PENDING" };
  assert.ok(f.state.policyStatus);
  const initial = record(f.state.policyStatus.revision);
  // Matching Gateway readbacks cannot enable an omitted Installation default
  // or add a second, broader rule beside the admitted public Git rule.
  const broad = {
    name: "broad",
    binaries: [{ path: "/usr/bin/git" }],
    endpoints: [{ host: "github.com", ports: [443] }],
  };
  const extra = publicReads ? broad : publicGitReadRule();
  f.sandbox.spec.policy = {
    ...baseline,
    network_policies: { ...baseline.network_policies, [extra.name]: extra },
  };
  initial.policy = f.sandbox.spec.policy;
  await assert.rejects(configure, OpenShellCredentialDeliveryRefusedError);
  f.sandbox.spec.policy = structuredClone(baseline);
  // A pending revision must still contain one of the approved policies.
  initial.policy = {
    ...baseline,
    network_policies: { ...baseline.network_policies, broad },
  };
  await assert.rejects(configure, OpenShellCredentialDeliveryRefusedError);
  initial.policy = baseline;
  initial.status = "POLICY_STATUS_FAILED";
  await assert.rejects(configure, OpenShellCredentialDeliveryRefusedError);
  // Stock OpenShell reports the initial idle policy before it has an active version.
  initial.status = "POLICY_STATUS_PENDING";
  await assert.rejects(configure, pending);
  assert.equal(resolutions(), 0);
  assert.equal(f.state.profile, undefined);
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.attaches.length, 0);
  assert.equal(f.state.policyUpdates.length, 0);
  initial.status = "POLICY_STATUS_LOADED";
  f.state.policyStatus.active_version = 1;
  const configured = await configure();
  assert.deepEqual(configured.credentialProjections, [
    { bindingRef: "repository", environment: "GITHUB_TOKEN", placeholder: { kind: "runtime" } },
  ]);
  assert.equal(resolutions(), 1);
  assert.equal(f.state.policyUpdates.length, 1);
  // The combined policy now exists at v2 while v1 is still active on the same Sandbox.
  const combined = record(f.state.policyStatus.revision);
  assert.equal(combined.version, 2);
  combined.status = "POLICY_STATUS_PENDING";
  f.state.policyStatus.active_version = 1;
  await assert.rejects(configure, pending);
  combined.status = "POLICY_STATUS_LOADED";
  await assert.rejects(configure, pending);
  f.state.policyStatus.active_version = 2;
  assert.deepEqual(await configure(), configured);
  assert.equal(resolutions(), 1);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.attaches.length, 1);
  assert.equal(f.state.updates.length, 0);
  assert.equal(f.state.policyUpdates.length, 1);
  // A resumed preparation must use the reduced effective policy even though the immutable
  // revision still contains the withdrawn Plugin. Recreate a missing Repository Provider.
  f.sandbox.spec.providers = [];
  f.state.provider = undefined;
  f.state.providerStatus = undefined;
  await f.proxy.configureDeployment(context, input);
  assert.equal(resolutions(), 2);
  assert.equal(f.state.creates.length, 2);
  assert.ok(record(f.sandbox.spec.policy!.network_policies).baseline);
  const source = structuredClone(f.sandbox.spec.policy!);
  assert.deepEqual(
    record(source.network_policies)[PUBLIC_GIT_READ_RULE_NAME],
    baseline.network_policies[PUBLIC_GIT_READ_RULE_NAME],
  );
  const repoRules = Object.values(record(source.network_policies)).filter(
    (rule) => !Object.hasOwn(baseline.network_policies, String(record(rule).name)),
  );
  // One rule per Git path plus publication; a retained revision keeps one per executable.
  assert.equal(repoRules.length, retained ? 26 : 6);
  assert.deepEqual(
    [
      ...new Set(
        repoRules.flatMap((rule) => (record(rule).binaries as Wire[]).map(({ path }) => path)),
      ),
    ].sort(),
    (retained
      ? [...RETAINED_GIT_EXECUTABLES, RETAINED_PULL_REQUEST_EXECUTABLE]
      : [ANY_EXECUTABLE]
    ).sort(),
  );
  const discovery = repoRules
    .map((rule) => (record(rule).endpoints as Wire[])[0]!)
    .find((endpoint) => endpoint.path === "/fixture/repository.git/info/refs")!;
  assert.deepEqual(record((discovery.rules as Wire[])[0]!).allow, {
    method: "GET",
    path: "/fixture/repository.git/info/refs",
    query: { service: { glob: "git-upload-pack" } },
  });
  assert.match(String(record(discovery.credential_binding).provider), /^oce-cs-/);
  // The publication endpoint uses the same Provider as smart Git and grants one request to every
  // process; a retained revision keeps its gh rule.
  assert.deepEqual(
    repoRules.flatMap((rule) =>
      (record(rule).endpoints as Wire[])
        .filter(({ host }) => host === "api.github.com")
        .map((endpoint) => ({ binaries: record(rule).binaries, endpoint })),
    ),
    [
      {
        binaries: [{ path: retained ? RETAINED_PULL_REQUEST_EXECUTABLE : ANY_EXECUTABLE }],
        endpoint: {
          host: "api.github.com",
          ports: [443],
          path: "/repos/fixture/write/pulls",
          protocol: "rest",
          enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
          rules: [{ allow: { method: "POST", path: "/repos/fixture/write/pulls" } }],
          credential_binding: discovery.credential_binding,
        },
      },
    ],
  );
  assert.equal(
    repoRules.some((rule) =>
      JSON.stringify(rule).includes("/fixture/repository.git/git-receive-pack"),
    ),
    false,
  );
  const writeDiscovery = repoRules
    .map((rule) => (record(rule).endpoints as Wire[])[0]!)
    .find((endpoint) => endpoint.path === "/fixture/write.git/info/refs")!;
  assert.deepEqual(
    (writeDiscovery.rules as Wire[]).map((rule) => record(record(rule.allow).query).service),
    [{ glob: "git-upload-pack" }, { glob: "git-receive-pack" }],
  );
  assert.ok(
    repoRules.some((rule) =>
      (record(rule).endpoints as Wire[]).some(
        (endpoint) => endpoint.path === "/fixture/write.git/git-receive-pack",
      ),
    ),
  );

  // The existing receipt fixture supplies controlled serving evidence; it does not qualify a live Sandbox.
  f.observeServing();
  const effective = structuredClone(source);
  for (const rule of Object.values(record(effective.network_policies))) {
    for (const endpoint of record(rule).endpoints as Wire[]) {
      if (endpoint.credential_binding) {
        endpoint.provider_credentialed = true;
      }
    }
  }
  f.sandbox.spec.policy = source;
  f.state.config!.policy = effective;
  record(f.state.policyStatus!.revision).policy = source;
  // Stock OpenShell adds name-only rules for attached endpointless Providers, including runtime files.
  f.sandbox.spec.providers.push(f.runtimeProvider);
  const effectiveRules = record(effective.network_policies);
  const inertRules = Object.fromEntries(
    f.sandbox.spec.providers.map((provider) => {
      const name = `_provider_${provider.replaceAll("-", "_")}`;
      return [name, { name }];
    }),
  );
  Object.assign(effectiveRules, inertRules);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "ready" });
  const foreignName = "_provider_foreign";
  effectiveRules[foreignName] = { name: foreignName };
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  Reflect.deleteProperty(effectiveRules, foreignName);
  const runtimeRule = `_provider_${f.runtimeProvider.replaceAll("-", "_")}`;
  effectiveRules[runtimeRule] = {
    ...inertRules[runtimeRule],
    binaries: [{ path: "/usr/bin/curl" }],
  };
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  effectiveRules[runtimeRule] = inertRules[runtimeRule];
  const effectiveDiscovery = Object.values(effectiveRules)
    .flatMap((rule) => (record(rule).endpoints as Wire[] | undefined) ?? [])
    .find((endpoint) => endpoint.path === discovery.path)!;
  Reflect.deleteProperty(record(record((effectiveDiscovery.rules as Wire[])[0]!).allow), "query");
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });
  record((effectiveDiscovery.rules as Wire[])[0]!).allow = structuredClone(
    record((discovery.rules as Wire[])[0]!).allow,
  );

  // OpenShell retains the creation policy in Sandbox.spec after UpdateConfig. Source refresh
  // must acknowledge the combined loaded policy against the trusted admitted revision instead.
  f.sandbox.spec.policy = structuredClone(baseline);
  const resolvedRevisions: string[] = [];
  let authorizePeer = false;
  const deniedPeer = new DependencyUnavailableError("The new recipient has no Source authority.");
  let denyRecipient = false;
  f.proxy.bindSourceRevisionResolver(async (sourceRef, agentId, revisionId) => {
    assert.deepEqual(sourceRef, repository.sourceRef);
    resolvedRevisions.push(revisionId);
    if (agentId === secondConfiguration.targetRef.agentId) {
      assert.equal(revisionId, secondConfiguration.targetRef.revisionId);
      if (!authorizePeer) {
        throw deniedPeer;
      }
      return {
        revision: {
          ...context.revision,
          agentId,
          id: revisionId,
          configurationId: secondConfiguration.configurationId,
        },
        activeBindingRefs: new Set([repository.bindingRef]),
      };
    }
    assert.equal(agentId, context.revision.agentId);
    assert.equal(revisionId, context.revision.id);
    if (denyRecipient) {
      throw new DependencyUnavailableError("The Agent no longer has Source authority.");
    }
    return { revision: context.revision, activeBindingRefs: new Set([repository.bindingRef]) };
  });
  let refreshResolutions = 0;
  const refresh = (version: string, duringResolution?: () => void) =>
    f.proxy.notifyCredentialUpdated(
      { sourceRef: repository.sourceRef, version },
      async () => {
        refreshResolutions++;
        duringResolution?.();
        return { credential: `synthetic-${version}`, version };
      },
      t.signal,
    );
  f.sourceVersions.set(repository.sourceRef.id, "github-v2");
  await refresh("github-v2");
  assert.equal(f.state.provider!.config.oce_source_version, "github-v2");
  const updates = f.state.updates.length;
  assert.equal(updates, 1);
  denyRecipient = true;
  f.state.sandboxInventoryMode = "second-page";
  await assert.rejects(refresh("github-revoked"), DependencyUnavailableError);
  assert.equal(refreshResolutions, 1, "recipient authorization precedes credential resolution");
  assert.equal(f.state.updates.length, updates, "a denied Agent cannot receive the new token");
  denyRecipient = false;
  f.state.sandboxInventoryMode = "repeated-token";
  await assert.rejects(refresh("github-incomplete"), OpenShellGatewayFailure);
  assert.equal(refreshResolutions, 1);
  assert.equal(f.state.updates.length, updates);
  assert.deepEqual(resolvedRevisions, Array(4).fill(context.revision.id));

  // Even a matching retry must authorize a recipient that attaches on page two during resolution.
  f.state.sandboxInventoryMode = "second-page";
  const late = addSecondSandboxTarget(f);
  const attachLate = () => {
    late.sandbox.spec.providers = [f.state.provider!.metadata.name];
    late.sandbox.spec.provider_attachment_epoch = randomUUID();
  };
  const beforeLate = f.state.statusReads.length;
  await assert.rejects(refresh("github-v2", attachLate), (error: unknown) => error === deniedPeer);
  assert.equal(f.state.statusReads.length, beforeLate);
  assert.equal(f.state.updates.length, updates);

  // When authorized, the peer still needs its own receipt. The fixture only serves the first
  // Sandbox's healthy receipt, which cannot confirm delivery to the second.
  late.sandbox.spec.providers = [];
  late.sandbox.spec.provider_attachment_epoch = "";
  authorizePeer = true;
  await assert.rejects(refresh("github-v2", attachLate), OpenShellCredentialDeliveryRefusedError);
  assert.ok(
    f.state.statusReads
      .slice(beforeLate)
      .some(
        (read) =>
          read.sandbox === late.sandbox.metadata.name &&
          read.provider === f.state.provider!.metadata.name,
      ),
  );
  assert.equal(f.state.updates.length, updates);
  assert.equal(f.sandboxes.pop(), late.sandbox);
  authorizePeer = false;
  f.state.sandboxInventoryMode = "normal";
  await refresh("github-v2");
  assert.equal(f.state.updates.length, updates);
  const beforeMarker = resolvedRevisions.length;

  // Same-version observation still checks the effective endpoint's native injection marker.
  Reflect.deleteProperty(effectiveDiscovery, "provider_credentialed");
  await assert.rejects(refresh("github-v2"), DependencyUnavailableError);
  assert.equal(f.state.updates.length, updates);
  effectiveDiscovery.provider_credentialed = true;
  assert.deepEqual(resolvedRevisions.slice(beforeMarker), Array(3).fill(context.revision.id));
  // A withdrawal that starts during resolution must stop delivery before the Gateway sees a write.
  const beforeWithdrawal = refreshResolutions;
  await assert.rejects(
    refresh("github-revoked-during-resolution", () => {
      denyRecipient = true;
    }),
    DependencyUnavailableError,
  );
  assert.equal(refreshResolutions, beforeWithdrawal + 1);
  assert.equal(
    f.state.updates.length,
    updates,
    "revocation during resolution must prevent the write",
  );
  assert.equal(f.state.provider!.config.oce_source_version, "github-v2");
  denyRecipient = false;
  assert.deepEqual(resolvedRevisions.slice(beforeMarker), Array(5).fill(context.revision.id));
  assert.deepEqual(f.sandbox.spec.policy, baseline);

  // Checking only the original recipients would miss a Sandbox that attaches during resolution.
  const newRecipient = addSecondSandboxTarget(f);
  await assert.rejects(
    refresh("github-new-peer", () => {
      newRecipient.sandbox.spec.providers.push(f.state.provider!.metadata.name);
    }),
    DependencyUnavailableError,
  );
  assert.equal(resolvedRevisions.at(-1), newRecipient.context.revision.id);
  assert.equal(f.state.updates.length, updates);
  assert.equal(f.state.provider!.config.oce_source_version, "github-v2");
  assert.equal(f.sandboxes.pop(), newRecipient.sandbox);

  // A withdrawal retry must not report the optional Plugin revoked while the retained Git
  // policy is loaded but its native credential delivery is no longer ready.
  effectiveDiscovery.provider_credentialed = false;
  await assert.rejects(
    f.proxy.removeDeployment(context, {
      targetRef: configuration.targetRef,
      bindingRefs: [optionalPlugin.bindingRef],
    }),
    {
      code: "CREDENTIAL_WITHDRAWAL_MISCONFIGURED",
      message:
        "The effective reduced policy is unsafe or retained credential delivery is not ready.",
    },
  );
  assert.deepEqual(f.state.detaches, []);
  effectiveDiscovery.provider_credentialed = true;

  // Even mutually consistent Gateway/supervisor readbacks cannot authorize a widened Git
  // discovery rule when the exact admitted revision still requires the service query.
  const discoveryAllow = structuredClone(record((discovery.rules as Wire[])[0]!).allow);
  const loadedDiscovery = Object.values(
    record(record(record(f.state.policyStatus!.revision).policy).network_policies),
  )
    .flatMap((rule) => record(rule).endpoints as Wire[])
    .find((endpoint) => endpoint.path === discovery.path)!;
  for (const endpoint of [loadedDiscovery, effectiveDiscovery]) {
    Reflect.deleteProperty(record(record((endpoint.rules as Wire[])[0]!).allow), "query");
  }
  // The write commits before the stale serving receipt refuses acknowledgment.
  f.sourceVersions.set(repository.sourceRef.id, "github-v3");
  await assert.rejects(refresh("github-v3"), DependencyUnavailableError);
  assert.equal(f.state.provider!.config.oce_source_version, "github-v3");
  for (const endpoint of [loadedDiscovery, effectiveDiscovery]) {
    record((endpoint.rules as Wire[])[0]!).allow = structuredClone(discoveryAllow);
  }

  f.proxy.bindSourceRevisionResolver(async () => ({
    revision: { ...context.revision, id: "other-revision" },
    activeBindingRefs: new Set([repository.bindingRef]),
  }));
  await assert.rejects(refresh("github-v4"), DependencyUnavailableError);

  const { sandbox: peer, context: peerBase } = addSecondSandboxTarget(f);
  const peerGrants = [{ repository: "fixture/write", access: "read" }] as const;
  const peerRequests = openShellRepositoryCredentialRequests(peerGrants);
  const peerInjection = {
    bindingRef: repository.bindingRef,
    allowedRequests: peerRequests.map((request) => ({
      ...request,
      presentation: { header: "authorization" },
    })),
  };
  const peerContext: CredentialDeploymentContext = {
    ...peerBase,
    revision: {
      ...peerBase.revision,
      sandboxPolicy: {
        ...context.revision.sandboxPolicy!,
        repositoryNetworkPolicy: admitRepositoryNetworkPolicy(peerGrants, grants)!,
      },
      credentialDeployment: {
        ...context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: [...peerRequests, pluginRequest] },
        bindings: [
          {
            ...context.revision.credentialDeployment!.bindings[0]!,
            injectionPolicy: { allowedRequests: peerInjection.allowedRequests },
          },
          {
            ...context.revision.credentialDeployment!.bindings[1]!,
            injectionPolicy: pluginInjection,
          },
        ],
      },
    },
  };
  // This wire fixture has one policy-readback slot. Present the peer's initially loaded
  // baseline while configuring it, then restore the victim's readback before withdrawal.
  const victimStatus = structuredClone(f.state.policyStatus);
  const victimConfig = structuredClone(f.state.config);
  peer.spec.policy = structuredClone(baseline);
  f.state.config = undefined;
  f.state.policyStatus = {
    revision: { version: 1, status: "POLICY_STATUS_LOADED", policy: baseline },
    active_version: 1,
  };
  await f.proxy.configureDeployment(peerContext, {
    ...secondConfiguration,
    bindings: input.bindings,
  });
  const sharedProvider = f.state.provider!.metadata.name;
  assert.equal(resolutions(), 2, "a peer must reuse the Source Provider without resolving again");
  assert.equal(f.state.creates.length, 2);
  assert.deepEqual(peer.spec.providers, [sharedProvider]);
  assert.deepEqual(record(f.state.policyStatus.revision).policy, peer.spec.policy);
  const peerPolicy = structuredClone(peer.spec.policy!);
  const peerEndpoints = Object.values(record(peerPolicy.network_policies)).flatMap(
    (rule) => record(rule).endpoints as Wire[],
  );
  assert.equal(
    peerEndpoints.some(({ host }) => host === "api.github.com"),
    false,
  );
  const peerDiscovery = peerEndpoints.find(
    (endpoint) => endpoint.path === "/fixture/write.git/info/refs",
  )!;
  assert.deepEqual(
    (peerDiscovery.rules as Wire[]).map((rule) => record(record(rule.allow).query).service),
    [{ glob: "git-upload-pack" }],
  );
  assert.equal(record(peerDiscovery.credential_binding).provider, sharedProvider);
  const peerUpload = peerEndpoints.find(
    (endpoint) => endpoint.path === "/fixture/write.git/git-upload-pack",
  )!;
  assert.deepEqual(record((peerUpload.rules as Wire[])[0]!).allow, {
    method: "POST",
    path: "/fixture/write.git/git-upload-pack",
  });
  assert.equal(record(peerUpload.credential_binding).provider, sharedProvider);
  assert.equal(
    peerEndpoints.some(
      (endpoint) =>
        String(endpoint.path).includes("/fixture/repository") ||
        String(endpoint.path).endsWith("/git-receive-pack"),
    ),
    false,
  );
  f.state.policyStatus = victimStatus;
  f.state.config = victimConfig;
  // A loaded policy that still permits Git after reduction is a definitive unsafe result.
  // The Worker must receive a withdrawal refusal before any Provider detach is acknowledged.
  f.state.policyUpdateReadback = "widened";
  await assert.rejects(
    f.proxy.removeDeployment(context, {
      targetRef: configuration.targetRef,
      bindingRefs: ["repository"],
    }),
    CredentialWithdrawalRefusedError,
  );
  assert.deepEqual(f.state.detaches, []);
  f.state.policyUpdateReadback = "normal";
  f.state.config!.policy = structuredClone(record(record(f.state.policyStatus!.revision).policy));
  Object.assign(record(record(f.state.config!.policy).network_policies), inertRules);
  await f.proxy.removeDeployment(context, {
    targetRef: configuration.targetRef,
    bindingRefs: ["repository"],
  });
  assert.deepEqual(f.sandbox.spec.providers, [f.runtimeProvider]);
  assert.deepEqual(peer.spec.providers, [sharedProvider]);
  assert.deepEqual(peer.spec.policy, peerPolicy);
  assert.equal(f.state.provider!.metadata.name, sharedProvider);
  assert.deepEqual(f.sandbox.spec.policy!.network_policies, baseline.network_policies);
  assert.equal(f.state.profileDeletes.length, 0);
}

test("OpenShell GitHub App Source admission requires exact repository sets and normalizes mixed-case scopes", () => {
  const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
  const clientId = "ccr_00000000-0000-4000-8000-000000000001";
  const otherClientId = "ccr_00000000-0000-4000-8000-000000000002";
  const tokenServiceInstanceId = "tsi_00000000-0000-4000-8000-000000000001";
  const permissions = {
    metadata: "read",
    contents: "write",
    issues: "read",
    pull_requests: "write",
  } as const;
  const sourcePermissions = {
    metadata: "read",
    contents: "write",
    pull_requests: "write",
  } as const;
  const registry: GitHubRepositoryRegistry = {
    version: 1,
    backendId: "github-backend",
    providerInstanceId: "github-provider",
    appId: "123456",
    githubInstallationId: "789012",
    maximumDurationSeconds: 600,
    repositories: [
      {
        repositoryRef: "first",
        repository: "fixture/first",
        namespaces: [
          {
            namespaceId,
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions,
          },
        ],
      },
      {
        repositoryRef: "second",
        repository: "fixture/second",
        namespaces: [
          {
            namespaceId,
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions,
          },
        ],
      },
    ],
  };
  const ceiling = [
    { repository: "fixture/first", access: "read" as const },
    { repository: "fixture/second", access: "write" as const },
  ];
  const firstBinding = resolveGitHubRepositoryBinding(registry, {
    namespaceId,
    repositoryRef: "first",
    profile: "github-repository",
  });
  const secondBinding = resolveGitHubRepositoryBinding(registry, {
    namespaceId,
    repositoryRef: "second",
    profile: "github-repository",
  });

  const makeSource = (
    id: string,
    repositories: readonly Readonly<{ repositoryId: string; repository: string }>[],
  ): GitHubAppInstallationCredentialSource => ({
    id,
    namespaceId,
    tokenServiceInstanceId,
    name: `Source ${id}`,
    type: "github-app-installation",
    credentialClientId: clientId,
    scope: {
      ...requireGitHubApp(registry),
      repositories,
      permissions: sourcePermissions,
    },
    state: "ready",
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  // Mixed-case persisted Source repositories must match canonical lowercase grants consistently.
  const twoRepoSource = makeSource("src_two", [
    { repositoryId: "73", repository: "Fixture/First" },
    { repositoryId: "74", repository: "Fixture/Second" },
  ]);
  const oneRepoSource = makeSource("src_one", [
    { repositoryId: "74", repository: "Fixture/Second" },
  ]);

  const singleRepoPrep = prepareGitHubRepositorySource(registry, {
    namespaceId,
    access: {
      defaultProfile: "github-repository",
      githubAppClientId: clientId,
      repositories: [{ repositoryRef: "second", access: "write" }],
    },
    bindings: [secondBinding],
    ceiling,
  });
  assert.ok(singleRepoPrep);
  // A superset Source covering [first, second] must not be reused for an Agent requesting [second].
  assert.equal(singleRepoPrep.resolveGrants(twoRepoSource), undefined);
  // An exact [second] Source matches and normalizes the repository name to lowercase.
  assert.deepEqual(singleRepoPrep.resolveGrants(oneRepoSource), [
    { repository: "fixture/second", access: "write" },
  ]);

  // Exact-set matching is order-independent when both repositories are requested.
  const twoRepoPrep = prepareGitHubRepositorySource(registry, {
    namespaceId,
    access: {
      defaultProfile: "github-repository",
      githubAppClientId: clientId,
      repositories: [
        { repositoryRef: "second", access: "write" },
        { repositoryRef: "first", access: "read" },
      ],
    },
    bindings: [secondBinding, firstBinding],
    ceiling,
  });
  assert.ok(twoRepoPrep);
  assert.equal(twoRepoPrep.resolveGrants(oneRepoSource), undefined);
  assert.deepEqual(twoRepoPrep.resolveGrants(twoRepoSource), [
    { repository: "fixture/first", access: "read" },
    { repository: "fixture/second", access: "write" },
  ]);

  assert.deepEqual(
    githubRepositorySourceCeiling(registry, {
      namespaceId,
      source: oneRepoSource,
      bindings: [secondBinding],
      ceiling,
    }),
    [{ repository: "fixture/second", access: "write" }],
  );

  // Mixed-case Source scope preserves PR publication when all Source repositories are granted.
  const admittedExact = admitGitHubRepositoryCredentials(registry, {
    sandbox: openShellAdmissionSandbox(),
    namespaceId,
    source: oneRepoSource,
    bindings: [secondBinding],
    grants: [{ repository: "fixture/second", access: "write" }],
    ceiling,
  });
  assert.ok(admittedExact);
  assert.ok(
    admittedExact.credentialRequests.some(
      ({ host, requestPolicy }) =>
        host === "api.github.com" &&
        requestPolicy?.type === "http" &&
        requestPolicy.method === "POST" &&
        requestPolicy.path === "/repos/fixture/second/pulls",
    ),
  );

  // Defense-in-depth: if a wider Source is ever evaluated directly, PR publication stays withheld.
  const admittedSuperset = admitGitHubRepositoryCredentials(registry, {
    sandbox: openShellAdmissionSandbox(),
    namespaceId,
    source: twoRepoSource,
    bindings: [secondBinding],
    grants: [{ repository: "fixture/second", access: "write" }],
    ceiling,
  });
  assert.ok(admittedSuperset);
  assert.deepEqual(
    admittedSuperset.credentialRequests.filter(({ host }) => host === "api.github.com"),
    authenticatedMetadata("fixture/second"),
  );
  assert.deepEqual(
    restrictRepositoryPullRequestCreation(
      [{ repository: "fixture/second", readIssues: true, createPullRequests: true }],
      [{ repository: "Fixture/Second" }],
      [{ repository: "fixture/second", access: "write" }],
    ),
    [{ repository: "fixture/second", readIssues: true, createPullRequests: true }],
  );

  // Active staged GitHub App Source authorization refuses Write->Read downgrades and Client changes,
  // while permitting Read->Write draft upgrades and matching mixed-case Source scopes.
  const writeGrants = [
    { repository: "fixture/first", access: "read" as const },
    { repository: "fixture/second", access: "write" as const },
  ];
  // The shared token still needs pull_requests:write for the first repository.
  // Removing publication from only the second must invalidate its frozen binding
  // even though the Source's aggregate permissions and Git access did not change.
  const narrowed: GitHubRepositoryRegistry = {
    ...registry,
    repositories: registry.repositories.map((entry) =>
      entry.repositoryRef !== "second"
        ? entry
        : {
            ...entry,
            namespaces: entry.namespaces.map((policy) => ({
              ...policy,
              apiLimits: { issues: "read", pull_requests: "none" },
            })),
          },
    ),
  };
  const selection = {
    sandbox: openShellAdmissionSandbox(),
    namespaceId,
    source: twoRepoSource,
    bindings: [firstBinding, secondBinding],
    grants: writeGrants,
    ceiling,
  };
  assert.ok(admitGitHubRepositoryCredentials(registry, selection));
  assert.equal(admitGitHubRepositoryCredentials(narrowed, selection), undefined);
  const replacement = resolveGitHubRepositoryBinding(narrowed, {
    namespaceId,
    repositoryRef: "second",
    profile: "github-repository",
  });
  const current = admitGitHubRepositoryCredentials(narrowed, {
    ...selection,
    bindings: [firstBinding, replacement],
  });
  assert.ok(current);
  assert.equal(
    current.credentialRequests.some(
      ({ host, requestPolicy }) =>
        host === "api.github.com" && requestPolicy?.path === "/repos/fixture/second/pulls",
    ),
    false,
  );

  const stagedRevision = {
    namespaceId,
    credentialSources: [
      {
        sourceId: "src_model",
        sourceType: "static",
        tokenServiceInstanceId: tokenServiceInstanceId,
      },
    ],
    harnessAuth: {
      method: "credential_source" as const,
      sourceId: "src_model",
    },
    credentialDeployment: {
      driver: {
        id: "openshell",
        implementation: "openshell",
        configurationId: "cfg_00000000-0000-4000-8000-000000000001",
      },
      proxyDriverId: "openshell",
      bindings: [
        {
          sourceRef: {
            kind: "credential_source" as const,
            namespaceId,
            id: twoRepoSource.id,
          },
          bindingRef: "repository",
          injectionPolicy: { allowedRequests: current.credentialRequests },
          consumer: { kind: "repository" as const },
          projection: {
            environment: "GITHUB_TOKEN",
          },
        },
      ],
      networkAccessPolicy: { allowed: [] },
    },
    repositoryCredentials: {
      authorization: "credential_source" as const,
      driver: { id: "repo", implementation: "github" },
      bindings: [firstBinding, secondBinding],
    },
    sandboxPolicy: {
      driverId: "openshell",
      implementation: "openshell",
      version: 1,
      defaults: {},
      additions: [],
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(writeGrants, writeGrants)!,
    },
  };
  const resolveBinding = (
    input: Parameters<typeof resolveGitHubRepositorySourceBinding>[1],
  ): string | undefined => resolveGitHubRepositorySourceBinding(registry, input);
  assert.equal(
    repositoryAccessAuthorizesStagedRevision(
      {
        defaultProfile: "github-repository",
        githubAppClientId: clientId,
        repositories: [
          { repositoryRef: "first", access: "read" },
          { repositoryRef: "second", access: "write" },
        ],
      },
      stagedRevision,
      twoRepoSource,
      resolveBinding,
    ),
    true,
  );
  // Missing owning boundary resolver fails closed without interpreting opaque grant IDs in OCC.
  assert.equal(
    repositoryAccessAuthorizesStagedRevision(
      {
        defaultProfile: "github-repository",
        githubAppClientId: clientId,
        repositories: [
          { repositoryRef: "first", access: "read" },
          { repositoryRef: "second", access: "write" },
        ],
      },
      stagedRevision,
      twoRepoSource,
      undefined,
    ),
    false,
  );
  // Changing the registry target for a ref fails closed when resolving the admitted binding.
  const shiftedRegistry: GitHubRepositoryRegistry = {
    ...registry,
    repositories: registry.repositories.map((entry) =>
      entry.repositoryRef === "second" ? { ...entry, repository: "fixture/other" } : entry,
    ),
  };
  assert.equal(
    repositoryAccessAuthorizesStagedRevision(
      {
        defaultProfile: "github-repository",
        githubAppClientId: clientId,
        repositories: [
          { repositoryRef: "first", access: "read" },
          { repositoryRef: "second", access: "write" },
        ],
      },
      stagedRevision,
      twoRepoSource,
      (input) => resolveGitHubRepositorySourceBinding(shiftedRegistry, input),
    ),
    false,
  );
  // Upgrading a Read grant to Write in the draft keeps the narrower running revision authorized.
  assert.equal(
    repositoryAccessAuthorizesStagedRevision(
      {
        defaultProfile: "github-repository",
        githubAppClientId: clientId,
        repositories: [
          { repositoryRef: "first", access: "write" },
          { repositoryRef: "second", access: "write" },
        ],
      },
      stagedRevision,
      twoRepoSource,
      resolveBinding,
    ),
    true,
  );
  // Downgrading Write to Read must refuse the running revision.
  assert.equal(
    repositoryAccessAuthorizesStagedRevision(
      {
        defaultProfile: "github-repository",
        githubAppClientId: clientId,
        repositories: [
          { repositoryRef: "first", access: "read" },
          { repositoryRef: "second", access: "read" },
        ],
      },
      stagedRevision,
      twoRepoSource,
      resolveBinding,
    ),
    false,
  );
  // Switching the GitHub App Client must refuse the running revision.
  assert.equal(
    repositoryAccessAuthorizesStagedRevision(
      {
        defaultProfile: "github-repository",
        githubAppClientId: otherClientId,
        repositories: [
          { repositoryRef: "first", access: "read" },
          { repositoryRef: "second", access: "write" },
        ],
      },
      stagedRevision,
      twoRepoSource,
      resolveBinding,
    ),
    false,
  );
});

test("OpenShell TokenService rejects static credentials containing CR, LF, or NUL before mutating state or the Gateway", async (t) => {
  const ownedNamespace = { ...namespace, id: `ns_${randomUUID()}` };
  const f = await fixture(t, ownedNamespace.name, ownedNamespace.id);
  const tokenServiceId = "openshell";
  const tokenServiceInstanceId = randomUUID();
  const backend: Backend<OpenShellGateway> = {
    ...f.backend,
    drivers: { ...f.backend.drivers, token_service: tokenServiceId },
  };
  const storeIdentity = await OpenShellTokenServiceDriver.readStoreIdentity(backend, t.signal);
  const platformState = new InMemoryPlatformState();
  await platformState.transact(async ({ installations, namespaces }) => {
    await installations.createInstallation({
      id: "installation",
      name: "Test",
      createdAt: ownedNamespace.createdAt,
    });
    await installations.selectTokenServiceInstance({
      id: tokenServiceInstanceId,
      driverId: tokenServiceId,
      storeIdentity,
    });
    await namespaces.createNamespace({ ...ownedNamespace, status: "ready" });
  });
  const driver = new OpenShellTokenServiceDriver({
    driverId: tokenServiceId,
    tokenServiceInstanceId,
    backend,
    storeIdentity,
    state: platformState,
    resolveNamespace: async () => ownedNamespace,
  });

  // OpenShell rejects CR, LF, and NUL at binding time; TokenService must refuse them at enrollment
  // before writing any Source record, Provider Profile, or Provider.
  for (const [invalid, expectedReason] of [
    ["synthetic-token\n", "line_break_not_allowed"],
    ["synthetic-token\r", "line_break_not_allowed"],
    ["synthetic-token\r\n", "line_break_not_allowed"],
    ["line1\nline2", "line_break_not_allowed"],
    ["synthetic-token\0", undefined],
  ] as const) {
    await assert.rejects(
      driver.createSource(
        {
          type: "static",
          namespaceId: ownedNamespace.id,
          name: "Rejected static key",
          secret: invalid,
          lifecycleConfig: { settings: {} },
          config: { provider_preset: "openai" },
        },
        t.signal,
      ),
      (error: unknown) => {
        assert.ok(error instanceof TokenServiceSourceInputError);
        assert.equal(error.reason, expectedReason);
        return true;
      },
    );
  }
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.profile, undefined);
  assert.deepEqual(
    await platformState.read((view) =>
      view.credentialSources.listCredentialSources(ownedNamespace.id),
    ),
    [],
  );

  const created = await driver.createSource(
    {
      type: "static",
      namespaceId: ownedNamespace.id,
      name: "Valid static key",
      secret: "synthetic-valid-token",
      lifecycleConfig: { settings: {} },
      config: { provider_preset: "openai" },
    },
    t.signal,
  );
  assert.equal(f.state.creates.length, 1);

  const instance = {
    sourceRef: {
      kind: "credential_source" as const,
      namespaceId: ownedNamespace.id,
      id: created.id,
    },
    tokenServiceInstanceId,
  };
  for (const [invalid, expectedReason] of [
    ["synthetic-rotated\n", "line_break_not_allowed"],
    ["synthetic-rotated\r", "line_break_not_allowed"],
    ["synthetic-rotated\r\n", "line_break_not_allowed"],
    ["line1\nline2", "line_break_not_allowed"],
    ["synthetic-rotated\0", undefined],
    ["", undefined],
  ] as const) {
    await assert.rejects(
      driver.updateSource(instance, { secret: invalid }, t.signal),
      (error: unknown) => {
        assert.ok(error instanceof TokenServiceSourceInputError);
        assert.equal(error.reason, expectedReason);
        return true;
      },
    );
  }
  assert.equal(f.state.updates.length, 0);

  await driver.updateSource(instance, { secret: "synthetic-rotated-token" }, t.signal);
  assert.equal(f.state.updates.length, 1);
});

test("staged OpenShell Proxy refuses pushed credentials containing CR, LF, or NUL before writing a Provider", async (t) => {
  const f = await fixture(t);
  for (const invalid of [
    "synthetic-material\n",
    "synthetic-material\r",
    "synthetic-material\r\n",
    "synthetic-material\0",
  ]) {
    f.setResolvedCredential(invalid, "source-v1");
    await assert.rejects(f.configure(), OpenShellCredentialDeliveryRefusedError);
  }
  assert.equal(f.state.creates.length, 0);

  f.setResolvedCredential("synthetic-material", "source-v1");
  await f.configure();
  assert.equal(f.state.creates.length, 1);
  f.observeServing();

  for (const invalid of [
    "synthetic-rotated\n",
    "synthetic-rotated\r",
    "synthetic-rotated\r\n",
    "synthetic-rotated\0",
  ]) {
    f.setResolvedCredential(invalid, "source-v2");
    await assert.rejects(f.notify("source-v2"), OpenShellCredentialDeliveryRefusedError);
  }
  assert.equal(f.state.updates.length, 0);
});

test("OpenShell direct credential_source policy enforces HEAD deny_rules, wildcard/L4/overlap refusals, and native single-binding", () => {
  const bearer = <T extends DeploymentRequestMatch>(match: T) => ({
    ...match,
    presentation: { header: "authorization" as const },
  });
  const modelBinding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source" as const, id: "cs_model", namespaceId: namespace.id },
    consumer: { kind: "model" as const, providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
  };
  const modelGrant = {
    binary: OPEN_SHELL_CODEX_BINARIES[0],
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  const modelRequest: DeploymentRequestMatch = {
    ...modelGrant,
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  const directSourceId = "cs_direct_api";
  const directBinding = {
    bindingRef: `credential_source:${directSourceId}`,
    sourceRef: {
      kind: "credential_source" as const,
      id: directSourceId,
      namespaceId: namespace.id,
    },
    consumer: { kind: "credential_source" as const },
    projection: { environment: "STRIPE_API_KEY" },
  };
  const directGetSubtree: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/v1/charges/**" },
  };
  const directPostExact: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/v1/charges" },
  };
  const basePolicy = {
    networkAccessPolicy: { allowed: [modelRequest, directGetSubtree, directPostExact] },
    bindings: [
      { ...modelBinding, injectionPolicy: { allowedRequests: [bearer(modelRequest)] } },
      {
        ...directBinding,
        injectionPolicy: { allowedRequests: [bearer(directGetSubtree), bearer(directPostExact)] },
      },
    ],
  };

  // GET without HEAD emits explicit HEAD deny_rules for both exact and /** forms, and
  // openShellPushedPolicyMatches refuses an effective policy that drops deny_rules.
  const compiled = compileOpenShellCredentialPolicy(basePolicy);
  const directRoutes = compiled.credentialRoutes.filter(
    ({ binding: candidate }) => candidate.consumer.kind === "credential_source",
  );
  assert.equal(directRoutes.length, 2);
  const revision = {
    ...completeSandboxRevision({
      id: "rev_direct_head",
      namespaceId: namespace.id,
      agentId: "agent_direct_head",
      sandboxDriverId: "sandbox",
      harness: { id: "codex", mode: "dedicated", version: "1", configuration: {} },
    }),
    sandboxPolicy: {
      driverId: "sandbox",
      implementation: "openshell",
      version: 1,
      defaults: {},
      additions: [
        {
          id: "stripe",
          binary: "/usr/bin/curl",
          host: "api.stripe.com",
          ports: [{ from: 443, to: 443 }],
        },
      ],
    },
    credentialDeployment: {
      ...basePolicy,
      driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "sandbox",
    },
  };
  const { admitted } = stagedCredentialPolicies(
    { version: 1, network_policies: {} },
    revision,
    revision.sandboxPolicy,
  );
  const admittedNetworks = record(admitted.network_policies);
  const stripeRules = Object.values(admittedNetworks)
    .map(record)
    .filter(({ endpoints }) => (endpoints as Wire[])[0]?.host === "api.stripe.com");
  // Every process in the Sandbox may use the direct routes; the saved curl rule is not reused.
  assert.deepEqual(
    stripeRules.map(({ binaries }) => binaries),
    [[{ path: "/**" }], [{ path: "/**" }]],
  );
  const stripeEndpoints = stripeRules.flatMap((rule) => rule.endpoints as Wire[]);
  assert.equal(stripeEndpoints.length, 2);
  const subtreeEndpoint = stripeEndpoints.find((endpoint) => endpoint.path === "/v1/charges/**")!;
  assert.deepEqual(subtreeEndpoint.deny_rules, [
    { method: "HEAD", path: "/v1/charges" },
    { method: "HEAD", path: "/v1/charges/**" },
  ]);
  // /v1/charges inherits GET from /v1/charges/** and therefore also denies HEAD.
  const exactEndpoint = stripeEndpoints.find((endpoint) => endpoint.path === "/v1/charges")!;
  assert.deepEqual(exactEndpoint.deny_rules, [{ method: "HEAD", path: "/v1/charges" }]);

  const effective = structuredClone(admitted);
  for (const rule of Object.values(record(effective.network_policies))) {
    for (const endpoint of record(rule).endpoints as Wire[]) {
      if (endpoint.credential_binding) {
        endpoint.provider_credentialed = true;
      }
    }
  }
  assert.equal(openShellPushedPolicyMatches(admitted, effective, compiled.credentialRoutes), true);
  // Dropping deny_rules on effective readback fails closed.
  const droppedDeny = structuredClone(effective);
  const effectiveStripeSubtree = Object.values(record(droppedDeny.network_policies))
    .flatMap((rule) => record(rule).endpoints as Wire[])
    .find((endpoint) => endpoint.path === "/v1/charges/**")!;
  Reflect.deleteProperty(effectiveStripeSubtree, "deny_rules");
  assert.equal(
    openShellPushedPolicyMatches(admitted, droppedDeny, compiled.credentialRoutes),
    false,
  );

  const head = (path: string): DeploymentRequestMatch => ({
    ...directGetSubtree,
    requestPolicy: { type: "http", method: "HEAD", path },
  });
  const stageDirect = (requests: DeploymentRequestMatch[], active?: ReadonlySet<string>) => {
    const headRevision = {
      ...revision,
      credentialDeployment: {
        ...revision.credentialDeployment,
        networkAccessPolicy: { allowed: [modelRequest, ...requests] },
        bindings: [
          {
            ...revision.credentialDeployment.bindings[0]!,
            injectionPolicy: { allowedRequests: [bearer(modelRequest)] },
          },
          {
            ...revision.credentialDeployment.bindings[1]!,
            injectionPolicy: { allowedRequests: requests.map(bearer) },
          },
        ],
      },
    };
    const staged = stagedCredentialPolicies(
      { version: 1, network_policies: {} },
      headRevision,
      headRevision.sandboxPolicy,
      active,
    ).admitted;
    return Object.values(record(staged.network_policies)).flatMap(
      (rule) => (record(rule).endpoints as Wire[] | undefined) ?? [],
    );
  };
  const subtree = (requests: DeploymentRequestMatch[]) =>
    stageDirect(requests).find((endpoint) => endpoint.path === "/v1/charges/**")!;

  // A retained revision may predate the admission check. Its deny must survive a render,
  // and removing the direct binding must still leave only the model route.
  const daily = head("/v1/charges/daily");
  const shadowed = [directGetSubtree, daily];
  assert.deepEqual(subtree(shadowed).deny_rules, subtreeEndpoint.deny_rules);
  assert.deepEqual(
    stageDirect(shadowed, new Set([modelBinding.bindingRef])).map(({ host }) => host),
    ["api.openai.com"],
  );
  // A same-path or inherited HEAD grant removes the deny from the GET subtree.
  assert.equal(subtree([directGetSubtree, head("/v1/charges/**")]).deny_rules, undefined);
  const inherited = subtree([daily, directGetSubtree, head("/v1/**")]);
  assert.equal(inherited.deny_rules, undefined);
  assert.ok((inherited.rules as Wire[]).some((rule) => record(rule.allow).method === "HEAD"));

  // Wildcard-host L4 addition overlapping direct route host on port 443 is refused.
  assert.throws(
    () =>
      compileOpenShellCredentialPolicy({
        ...basePolicy,
        networkAccessPolicy: {
          allowed: [
            ...basePolicy.networkAccessPolicy.allowed,
            { binary: "/usr/bin/curl", host: "*.stripe.com", ports: [{ from: 443, to: 443 }] },
          ],
        },
      }),
    /staged native credential policy is unsupported/i,
  );

  // Unreplaced exact L4 addition on direct host/port is refused.
  assert.throws(
    () =>
      compileOpenShellCredentialPolicy({
        ...basePolicy,
        networkAccessPolicy: {
          allowed: [
            ...basePolicy.networkAccessPolicy.allowed,
            { binary: "/usr/bin/curl", host: "api.stripe.com", ports: [{ from: 443, to: 443 }] },
          ],
        },
      }),
    /staged native credential policy is unsupported/i,
  );

  // IPv4 literal, non-443 port, non-standard HTTP method, and reserved env are refused.
  for (const invalidDirect of [
    { ...directGetSubtree, host: "10.0.0.5" },
    { ...directGetSubtree, host: "0x7f.0.0.1" },
    { ...directGetSubtree, ports: [{ from: 8443, to: 8443 }] },
    { ...directGetSubtree, requestPolicy: { type: "http" as const, method: "*", path: "/v1/x" } },
    {
      ...directGetSubtree,
      requestPolicy: { type: "http" as const, method: "PROPFIND", path: "/v1/x" },
    },
  ]) {
    assert.throws(
      () =>
        compileOpenShellCredentialPolicy({
          networkAccessPolicy: { allowed: [modelRequest, invalidDirect] },
          bindings: [
            { ...modelBinding, injectionPolicy: { allowedRequests: [bearer(modelRequest)] } },
            { ...directBinding, injectionPolicy: { allowedRequests: [bearer(invalidDirect)] } },
          ],
        }),
      /staged native credential policy is unsupported/i,
    );
  }
  // A saved policy is checked by name shape only. Admission refuses a reserved name; one that a
  // later rule reserves must not make a running revision's policy unreadable.
  assert.equal(isAllowedDirectCredentialEnvironment("OCE_RESERVED"), false);
  assert.doesNotThrow(() =>
    compileOpenShellCredentialPolicy({
      ...basePolicy,
      bindings: [
        basePolicy.bindings[0]!,
        { ...basePolicy.bindings[1]!, projection: { environment: "OCE_RESERVED" } },
      ],
    }),
  );
  for (const environment of ["lower", "1TOKEN", `A${"B".repeat(128)}`]) {
    assert.throws(
      () =>
        compileOpenShellCredentialPolicy({
          ...basePolicy,
          bindings: [
            basePolicy.bindings[0]!,
            { ...basePolicy.bindings[1]!, projection: { environment } },
          ],
        }),
      /staged native credential policy is unsupported/i,
      environment,
    );
  }

  // Two direct Sources cannot cover the same path, even with different methods.
  const overlapBinding = {
    bindingRef: "credential_source:cs_other",
    sourceRef: { kind: "credential_source" as const, id: "cs_other", namespaceId: namespace.id },
    consumer: { kind: "credential_source" as const },
    projection: { environment: "OTHER_API_KEY" },
  };
  const overlapRequest: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "DELETE", path: "/v1/charges/ch_1" },
  };
  assert.throws(
    () =>
      compileOpenShellCredentialPolicy({
        networkAccessPolicy: { allowed: [modelRequest, directGetSubtree, overlapRequest] },
        bindings: [
          { ...modelBinding, injectionPolicy: { allowedRequests: [bearer(modelRequest)] } },
          { ...directBinding, injectionPolicy: { allowedRequests: [bearer(directGetSubtree)] } },
          { ...overlapBinding, injectionPolicy: { allowedRequests: [bearer(overlapRequest)] } },
        ],
      }),
    /staged native credential policy is unsupported/i,
  );

  // One binary can use both Sources on the same host only when their paths are disjoint.
  const sharedSnapshot = {
    ...revision.sandboxPolicy,
    additions: [{ id: "shared-api", ...modelGrant }],
  };
  const stageSharedHost = (path: string) => {
    const direct = {
      ...modelGrant,
      requestPolicy: { type: "http" as const, method: "GET", path },
    };
    return stagedCredentialPolicies(
      { version: 1, network_policies: {} },
      {
        ...revision,
        sandboxPolicy: sharedSnapshot,
        credentialDeployment: {
          ...revision.credentialDeployment,
          networkAccessPolicy: { allowed: [modelRequest, direct] },
          bindings: [
            {
              ...revision.credentialDeployment.bindings[0]!,
              injectionPolicy: { allowedRequests: [bearer(modelRequest)] },
            },
            {
              ...revision.credentialDeployment.bindings[1]!,
              injectionPolicy: { allowedRequests: [bearer(direct)] },
            },
          ],
        },
      },
      sharedSnapshot,
      undefined,
      true,
    );
  };
  const shared = stageSharedHost("/v1/models");
  assert.deepEqual(shared.idle.network_policies, {});
  const rules = Object.values(record(shared.admitted.network_policies)).map(record);
  assert.equal(rules.length, 2);
  for (const [path, method, sourceId] of [
    ["/v1/responses", "POST", modelBinding.sourceRef.id],
    ["/v1/models", "GET", directBinding.sourceRef.id],
  ] as const) {
    const rule = rules.find(({ endpoints }) => (endpoints as Wire[])[0]?.path === path);
    assert.ok(rule);
    assert.deepEqual(rule.binaries, [{ path: modelRequest.binary }]);
    assert.deepEqual(rule.endpoints, [
      {
        host: modelRequest.host,
        ports: [443],
        path,
        protocol: "rest",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        rules: [{ allow: { method, path } }],
        ...(method === "GET" ? { deny_rules: [{ method: "HEAD", path }] } : {}),
        credential_binding: { provider: openShellProviderName(sourceId) },
      },
    ]);
  }
  for (const path of ["/v1/responses", "/v1/**"]) {
    assert.throws(() => stageSharedHost(path), /staged native credential policy is unsupported/i);
  }

  // Native OpenShell TokenService refuses binding the same Source twice (e.g. model + direct).
  assert.throws(
    () =>
      compileOpenShellCredentialPolicy(
        {
          ...basePolicy,
          bindings: [
            basePolicy.bindings[0]!,
            {
              ...basePolicy.bindings[1]!,
              sourceRef: modelBinding.sourceRef,
              consumer: { kind: "credential_source" },
            },
          ],
        },
        undefined,
        true,
      ),
    /cannot be bound twice/i,
  );

  // A direct binding on a natively held Source compiles to that Source's own Provider.
  const native = compileOpenShellCredentialPolicy(basePolicy, undefined, true);
  assert.deepEqual(
    native.credentialRoutes
      .filter(({ binding: candidate }) => candidate.consumer.kind === "credential_source")
      .map(({ provider }) => provider),
    [openShellProviderName(directSourceId), openShellProviderName(directSourceId)],
  );
});

test("staged OpenShell Proxy attaches a natively held Source's own Provider for a direct binding", async (t) => {
  for (const sourceType of ["static", "oauth2-refresh-token"] as const) {
    await t.test(sourceType, async (t) => {
      const f = await fixture(t);
      const proxy = f.createProxy("openshell/token-service");
      const direct = {
        bindingRef: `credential_source:${binding.sourceRef.id}`,
        sourceRef: binding.sourceRef,
        consumer: { kind: "credential_source" as const },
        projection: { environment: "REPORTS_TOKEN" },
      };
      const directRequest = {
        binary: "/usr/bin/curl",
        host: "api.reports.example",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http" as const, method: "POST", path: "/v1/reports" },
      };
      const directInjection = {
        bindingRef: direct.bindingRef,
        allowedRequests: [{ ...directRequest, presentation: { header: "authorization" as const } }],
      };
      const context: CredentialDeploymentContext = {
        ...f.context,
        revision: {
          ...f.context.revision,
          credentialSources: [
            {
              sourceId: binding.sourceRef.id,
              sourceType,
              tokenServiceInstanceId: "tokens",
              connectionTemplate: { id: "ct_reports", version: 1 },
            },
          ],
          credentialDeployment: {
            ...f.context.revision.credentialDeployment!,
            networkAccessPolicy: { allowed: [directRequest] },
            bindings: [
              { ...direct, injectionPolicy: { allowedRequests: directInjection.allowedRequests } },
            ],
          },
        },
      };
      const name = openShellProviderName(binding.sourceRef.id);
      const id = randomUUID();
      f.state.provider = {
        metadata: { name, id, workspace: namespace.name, resource_version: "3", labels: {} },
        type: name,
        profile_workspace: namespace.name,
        config: {},
      };
      proxy.bindNativeSourceResolver(async (source: CredentialSourceReference) => {
        assert.deepEqual(source, binding.sourceRef);
        return {
          workspace: namespace.name,
          workspaceId: "workspace-id",
          name,
          id,
          resourceVersion: "3",
          profileVersion: "1",
        };
      });
      await proxy.configureDeployment(context, {
        ...configuration,
        bindings: [
          { bindingRef: direct.bindingRef, resolveCredential: f.suppliedBinding.resolveCredential },
        ],
      });
      // The Gateway holds and renews the Source; the Proxy neither copies nor resolves it.
      assert.deepEqual(f.sandbox.spec.providers, [name]);
      assert.equal(f.resolutions(), 0);
      assert.equal(f.state.creates.length, 0);
    });
  }
});

test("OpenShell credentialed routes accept the any-executable path on direct, model and repository bindings; undeclared plugin access and other globs are refused, and an L4 rule may not overlap a credentialed route", () => {
  const directBinding = {
    bindingRef: "credential_source:cs_direct_any",
    sourceRef: {
      kind: "credential_source" as const,
      id: "cs_direct_any",
      namespaceId: namespace.id,
    },
    consumer: { kind: "credential_source" as const },
    projection: { environment: "REPORTS_TOKEN" },
  };
  const route = (binary: string, path = "/v1/daily"): DeploymentRequestMatch => ({
    binary,
    host: "reports.example.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path },
  });
  const policyWith = (
    requests: readonly DeploymentRequestMatch[],
    network: readonly DeploymentRequestMatch[] = requests,
    binding: BindingTarget = directBinding,
  ) => ({
    networkAccessPolicy: { allowed: [...network] },
    bindings: [
      {
        ...binding,
        injectionPolicy: {
          allowedRequests: requests.map((request) => ({
            ...request,
            presentation: { header: "authorization" as const },
          })),
        },
      },
    ],
  });
  const render = (policy: ReturnType<typeof policyWith>) => {
    const revision = {
      ...completeSandboxRevision({
        id: "rev_direct_any",
        namespaceId: namespace.id,
        agentId: "agent_direct_any",
        sandboxDriverId: "sandbox",
        harness: { id: "codex", mode: "dedicated", version: "1", configuration: {} },
      }),
      sandboxPolicy: {
        driverId: "sandbox",
        implementation: "openshell",
        version: 1,
        defaults: {},
        additions: [],
      },
      credentialDeployment: {
        ...policy,
        driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
        proxyDriverId: "sandbox",
      },
    };
    return stagedCredentialPolicies(
      { version: 1, network_policies: {} },
      revision,
      revision.sandboxPolicy,
    ).admitted;
  };
  const anyRoute = route(ANY_EXECUTABLE);
  const compiled = compileOpenShellCredentialPolicy(policyWith([anyRoute]));
  assert.deepEqual(
    compiled.credentialRoutes.map(({ binary }) => binary),
    [ANY_EXECUTABLE],
  );
  const admitted = render(policyWith([anyRoute]));
  const rules = Object.values(record(admitted.network_policies)).map(record);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0]!.binaries, [{ path: "/**" }]);
  assert.deepEqual(rules[0]!.endpoints, [
    {
      host: "reports.example.com",
      ports: [443],
      path: "/v1/daily",
      protocol: "rest",
      enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      rules: [{ allow: { method: "GET", path: "/v1/daily" } }],
      deny_rules: [{ method: "HEAD", path: "/v1/daily" }],
      credential_binding: { provider: compiled.credentialRoutes[0]!.provider },
    },
  ]);
  const effective = structuredClone(admitted);
  for (const rule of Object.values(record(effective.network_policies))) {
    for (const endpoint of record(rule).endpoints as Wire[]) {
      endpoint.provider_credentialed = true;
    }
  }
  assert.equal(openShellPushedPolicyMatches(admitted, effective, compiled.credentialRoutes), true);

  const refused = (policy: Parameters<typeof compileOpenShellCredentialPolicy>[0], label: string) =>
    assert.throws(
      () => compileOpenShellCredentialPolicy(policy),
      /staged native credential policy is unsupported/i,
      label,
    );
  // Only the exact any-executable path is accepted; other globs stay refused.
  for (const binary of ["/usr/bin/*", "/usr/**", "/usr/bin/cur?", "/usr/bin/[c]url", "/**/curl"]) {
    refused(policyWith([route(binary)]), binary);
  }
  // The compile decides by the shape of the rule, not by the consumer kind: a model or
  // repository route naming every executable compiles too. Admission renders model routes
  // and repository Git routes this way on OpenShell.
  const modelAny = { ...request, binary: ANY_EXECUTABLE } satisfies DeploymentRequestMatch;
  const modelPolicy = policyWith([modelAny], undefined, binding);
  assert.deepEqual(
    compileOpenShellCredentialPolicy(modelPolicy).credentialRoutes.map(({ binary }) => binary),
    [ANY_EXECUTABLE],
  );
  // OCC removes the protected port before compilation. A leftover transport grant
  // would contradict the request restriction in a stored deployment.
  const otherOnModelHost = (binary: string): DeploymentRequestMatch => ({
    binary,
    host: request.host,
    ports: [{ from: 443, to: 443 }],
  });
  refused(
    policyWith([modelAny], [modelAny, otherOnModelHost("/usr/bin/curl")], binding),
    "one plain grant on the model host",
  );
  refused(
    policyWith(
      [modelAny],
      [modelAny, otherOnModelHost("/usr/bin/curl"), otherOnModelHost("/usr/bin/wget")],
      binding,
    ),
    "two plain grants on the model host",
  );
  const modelRules = Object.values(record(render(modelPolicy).network_policies)).map(record);
  assert.equal(modelRules.length, 1);
  assert.deepEqual(modelRules[0]!.binaries, [{ path: "/**" }]);
  assert.equal(record((modelRules[0]!.endpoints as Wire[])[0]).host, request.host);
  const repositoryBinding = {
    bindingRef: "repository",
    sourceRef: { kind: "credential_source" as const, id: "cs_repo_any", namespaceId: namespace.id },
    consumer: { kind: "repository" as const },
    projection: { environment: "GITHUB_TOKEN" },
  };
  const repositoryAny: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/fixture/write.git/info/refs" },
  };
  // The selected Proxy renders repository routes from this compiled route; the Sandbox
  // render leaves them to it.
  assert.deepEqual(
    compileOpenShellCredentialPolicy(
      policyWith([repositoryAny], undefined, repositoryBinding),
    ).credentialRoutes.map(({ binary, binding }) => [binding.consumer.kind, binary]),
    [["repository", ANY_EXECUTABLE]],
  );
  // An L4 rule is refused when it overlaps a credentialed route, whatever its executable;
  // the any-executable path on an L4 rule elsewhere is not refused by this compile.
  const l4 = (binary: string, host = "reports.example.com"): DeploymentRequestMatch => ({
    binary,
    host,
    ports: [{ from: 443, to: 443 }],
  });
  refused(policyWith([anyRoute], [anyRoute, l4(ANY_EXECUTABLE)]), "L4 every process, same host");
  refused(policyWith([anyRoute], [anyRoute, l4("/usr/bin/curl")]), "L4 one executable, same host");
  assert.doesNotThrow(() =>
    compileOpenShellCredentialPolicy(
      policyWith([anyRoute], [anyRoute, l4(ANY_EXECUTABLE, "other.example.com")]),
    ),
  );
  // Slack binds its server to an executable. Changing the protocol to REST must
  // not allow a caller to broaden that binding to every process.
  const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
  assert.ok(slack);
  const pluginBinding = {
    bindingRef: "plugin-any",
    sourceRef: {
      kind: "credential_source" as const,
      id: "cs_plugin_any",
      namespaceId: namespace.id,
    },
    consumer: {
      kind: "plugin" as const,
      pluginId: slack.id,
      requirement: slack.slotId,
      connection: "default",
    },
    projection: { environment: slack.credentialEnvironment },
  };
  const mcpRoute = (binary: string): DeploymentRequestMatch => ({
    binary,
    host: slack.endpoint.host,
    ports: [{ from: slack.endpoint.port, to: slack.endpoint.port }],
    requestPolicy: { type: "mcp", method: "initialize", path: slack.endpoint.path },
  });
  assert.doesNotThrow(() =>
    compileOpenShellCredentialPolicy(
      policyWith([mcpRoute(slack.binaryPath)], undefined, pluginBinding),
    ),
  );
  refused(policyWith([mcpRoute(ANY_EXECUTABLE)], undefined, pluginBinding), "plugin MCP");
  refused(policyWith([anyRoute], undefined, pluginBinding), "plugin REST");
  refused(
    policyWith(
      [
        {
          ...mcpRoute(slack.binaryPath),
          requestPolicy: { type: "http", method: "POST", path: slack.endpoint.path },
        },
      ],
      undefined,
      pluginBinding,
    ),
    "MCP binding cannot authorize REST even on its own executable",
  );
});

function pluginRoutes() {
  const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
  assert.ok(slack);
  const { binaryPath: binary, endpoint } = slack;
  const route = (
    pluginId: string,
    environment: string,
    host: string,
    requestPolicy: NonNullable<DeploymentRequestMatch["requestPolicy"]>,
  ) => ({
    binding: {
      bindingRef: "plugin-shared",
      sourceRef: { kind: "credential_source", id: "cs_plugin_shared", namespaceId: namespace.id },
      consumer: { kind: "plugin", pluginId, requirement: "account", connection: "default" },
      projection: { environment },
    } satisfies BindingTarget,
    requests: [{ binary, host, ports: [{ from: 443, to: 443 }], requestPolicy }],
  });
  return {
    slack,
    restRoute: (host: string, path: string) =>
      route("test-plugin:reports", "REPORTS_PLUGIN_TOKEN", host, {
        type: "http",
        method: "GET",
        path,
      }),
    mcp: route(slack.id, slack.credentialEnvironment, endpoint.host, {
      type: "mcp",
      method: "initialize",
      path: endpoint.path,
    }),
  };
}

test("OpenShell keeps an any-executable direct route to its own paths beside saved rules, Installation defaults and model, Plugin and managed MCP routes on the same host", () => {
  const bearer = <T extends DeploymentRequestMatch>(match: T) => ({
    ...match,
    presentation: { header: "authorization" as const },
  });
  const directBinding: BindingTarget = {
    bindingRef: "credential_source:cs_direct_shared",
    sourceRef: { kind: "credential_source", id: "cs_direct_shared", namespaceId: namespace.id },
    consumer: { kind: "credential_source" },
    projection: { environment: "REPORTS_TOKEN" },
  };
  const direct = (host: string, path: string, method = "GET"): DeploymentRequestMatch => ({
    binary: ANY_EXECUTABLE,
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method, path },
  });
  type Bound = {
    readonly binding: BindingTarget;
    readonly requests: readonly DeploymentRequestMatch[];
  };
  const policyWith = (
    directRequests: readonly DeploymentRequestMatch[],
    others: readonly Bound[] = [],
    l4: readonly DeploymentRequestMatch[] = [],
  ) => {
    const bound: readonly Bound[] = [
      ...others,
      { binding: directBinding, requests: directRequests },
    ];
    return {
      networkAccessPolicy: { allowed: [...l4, ...bound.flatMap(({ requests }) => requests)] },
      bindings: bound.map(({ binding, requests }) => ({
        ...binding,
        injectionPolicy: { allowedRequests: requests.map(bearer) },
      })),
    };
  };
  type Policy = ReturnType<typeof policyWith>;
  const routesOf = (policy: Policy, defaults?: Readonly<Record<string, unknown>>) =>
    compileOpenShellCredentialPolicy(policy, defaults).credentialRoutes.map((route) => [
      route.binding.consumer.kind,
      route.binary,
      route.path,
    ]);
  const refused = (policy: Policy, label: string, defaults?: Readonly<Record<string, unknown>>) =>
    assert.throws(
      () => compileOpenShellCredentialPolicy(policy, defaults),
      /staged native credential policy is unsupported/i,
      label,
    );
  const reports = "reports.example.com";
  const daily = direct(reports, "/v1/daily");
  const directRoute = ["credential_source", ANY_EXECUTABLE, "/v1/daily"];

  // Saved rules. Admission takes port 443 away from each exact rule for a direct host and
  // refuses a wildcard rule that covers it. The compile refuses whatever still reaches that
  // port and leaves other ports and hosts alone, whatever executable or glob the rule names.
  const l4 = (binary: string, host: string, from: number, to = from): DeploymentRequestMatch => ({
    binary,
    host,
    ports: [{ from, to }],
  });
  for (const rule of [
    l4("/usr/bin/curl", reports, 8443),
    l4("/usr/bin/curl", reports, 80, 442),
    l4("/usr/bin/*", reports, 444, 500),
    l4("/usr/bin/curl", "*.example.com", 8443),
    l4("/usr/bin/*", "other.example.com", 443),
  ]) {
    assert.deepEqual(
      routesOf(policyWith([daily], [], [rule])),
      [directRoute],
      JSON.stringify(rule),
    );
  }
  for (const rule of [
    l4("/usr/bin/curl", reports, 400, 500),
    l4("/usr/bin/*", reports, 443),
    l4(ANY_EXECUTABLE, reports, 1, 1024),
    l4("/usr/bin/curl", "*.example.com", 443),
    l4("/usr/bin/curl", "*.example.com", 80, 8443),
  ]) {
    refused(policyWith([daily], [], [rule]), JSON.stringify(rule));
  }

  // Installation defaults are not replaced by a direct route: a default rule that can reach
  // the Template host on port 443, by exact host or by wildcard, refuses the deployment.
  const defaultRule = (host: string, port: number) => ({
    baseline: {
      name: "baseline",
      binaries: [{ path: "/usr/bin/curl" }],
      endpoints: [{ host, ports: [port] }],
    },
  });
  refused(policyWith([daily]), "default rule, same host", defaultRule(reports, 443));
  refused(policyWith([daily]), "default rule, wildcard host", defaultRule("*.example.com", 443));
  for (const defaults of [defaultRule(reports, 8443), defaultRule("other.example.com", 443)]) {
    assert.deepEqual(routesOf(policyWith([daily]), defaults), [directRoute]);
  }

  // Two direct bindings may share a host on disjoint paths; each keeps its own Provider.
  const otherBinding: BindingTarget = {
    bindingRef: "credential_source:cs_direct_other",
    sourceRef: { kind: "credential_source", id: "cs_direct_other", namespaceId: namespace.id },
    consumer: { kind: "credential_source" },
    projection: { environment: "OTHER_TOKEN" },
  };
  const other = (path: string): Bound => ({
    binding: otherBinding,
    requests: [direct(reports, path, "POST")],
  });
  const two = compileOpenShellCredentialPolicy(
    policyWith([daily], [other("/v2/items/**")]),
  ).credentialRoutes;
  assert.deepEqual(
    two.map(({ binary, path }) => [binary, path]),
    [
      [ANY_EXECUTABLE, "/v2/items/**"],
      [ANY_EXECUTABLE, "/v1/daily"],
    ],
  );
  assert.equal(new Set(two.map(({ provider }) => provider)).size, 2);
  refused(policyWith([daily], [other("/v1/**")]), "two direct bindings, overlapping paths");

  // The model route keeps its executable while a direct route on the same host names every
  // executable. Their paths must be disjoint, whatever the methods.
  const model: Bound = { binding, requests: [request] };
  const beside = policyWith(
    [direct(request.host, "/v1/models")],
    [model],
    [l4("/usr/bin/curl", request.host, 444), l4("/usr/bin/*", "tools.example.com", 443)],
  );
  assert.deepEqual(routesOf(beside), [
    ["model", request.binary, "/v1/responses"],
    ["credential_source", ANY_EXECUTABLE, "/v1/models"],
  ]);
  for (const path of ["/v1/responses", "/v1/**"]) {
    refused(policyWith([direct(request.host, path)], [model]), `model host ${path}`);
  }
  // The Sandbox policy snapshot keeps the saved rules as saved. The render takes port 443 of
  // the shared host away from each of them, whatever its executable, and passes a glob in a
  // plain rule for another host through unchanged.
  const additions: SandboxNetworkGrant[] = [
    {
      id: "model-host",
      binary: request.binary,
      host: request.host,
      ports: [{ from: 443, to: 443 }],
    },
    {
      id: "model-curl",
      binary: "/usr/bin/curl",
      host: request.host,
      ports: [{ from: 443, to: 444 }],
    },
    {
      id: "tools",
      binary: "/usr/bin/*",
      host: "tools.example.com",
      ports: [{ from: 443, to: 443 }],
    },
  ];
  const revision = {
    ...completeSandboxRevision({
      id: "rev_direct_shared",
      namespaceId: namespace.id,
      agentId: "agent_direct_shared",
      sandboxDriverId: "sandbox",
      harness: { id: "codex", mode: "dedicated", version: "1", configuration: {} },
    }),
    sandboxPolicy: {
      driverId: "sandbox",
      implementation: "openshell",
      version: 1,
      defaults: {},
      additions,
    },
    credentialDeployment: {
      ...beside,
      driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "sandbox",
    },
  };
  const rendered = Object.values(
    record(
      stagedCredentialPolicies(
        { version: 1, network_policies: {} },
        revision,
        revision.sandboxPolicy,
      ).admitted.network_policies,
    ),
  ).map((value) => {
    const rule = record(value);
    const endpoint = record((rule.endpoints as Wire[])[0]);
    return JSON.stringify([rule.binaries, endpoint.host, endpoint.ports, endpoint.path ?? null]);
  });
  assert.deepEqual(
    rendered.sort(),
    [
      [[{ path: "/**" }], request.host, [443], "/v1/models"],
      [[{ path: "/usr/bin/*" }], "tools.example.com", [443], null],
      [[{ path: "/usr/bin/curl" }], request.host, [444], null],
      [[{ path: request.binary }], request.host, [443], "/v1/responses"],
    ]
      .map((rule) => JSON.stringify(rule))
      .sort(),
  );

  // A Plugin REST route and a managed MCP route keep the executable of their install beside
  // a direct route on the same host, again only on disjoint paths.
  const { slack, restRoute, mcp } = pluginRoutes();
  const rest = restRoute(reports, "/v2/items");
  assert.deepEqual(routesOf(policyWith([daily], [rest])), [
    ["plugin", slack.binaryPath, "/v2/items"],
    directRoute,
  ]);
  for (const path of ["/v2/items", "/v2/**"]) {
    refused(policyWith([direct(reports, path, "POST")], [rest]), `Plugin REST ${path}`);
  }
  assert.deepEqual(routesOf(policyWith([direct(slack.endpoint.host, "/v1/daily")], [mcp])), [
    ["plugin", slack.binaryPath, slack.endpoint.path],
    directRoute,
  ]);
  refused(
    policyWith([direct(slack.endpoint.host, slack.endpoint.path)], [mcp]),
    "managed MCP, same path",
  );
});

test("OpenShell keeps the any-executable model route to its own paths beside saved rules, Installation defaults and direct, Plugin and managed MCP routes on its host", () => {
  const bearer = <T extends DeploymentRequestMatch>(match: T) => ({
    ...match,
    presentation: { header: "authorization" as const },
  });
  const anyRoute = (host: string, path: string, method = "POST"): DeploymentRequestMatch => ({
    binary: ANY_EXECUTABLE,
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method, path },
  });
  const directBinding: BindingTarget = {
    bindingRef: "credential_source:cs_direct_model_host",
    sourceRef: { kind: "credential_source", id: "cs_direct_model_host", namespaceId: namespace.id },
    consumer: { kind: "credential_source" },
    projection: { environment: "REPORTS_TOKEN" },
  };
  type Bound = {
    readonly binding: BindingTarget;
    readonly requests: readonly DeploymentRequestMatch[];
  };
  const policyWith = (
    modelRequests: readonly DeploymentRequestMatch[],
    others: readonly Bound[] = [],
    l4: readonly DeploymentRequestMatch[] = [],
  ) => {
    const bound: readonly Bound[] = [{ binding, requests: modelRequests }, ...others];
    return {
      networkAccessPolicy: { allowed: [...l4, ...bound.flatMap(({ requests }) => requests)] },
      bindings: bound.map(({ binding, requests }) => ({
        ...binding,
        injectionPolicy: { allowedRequests: requests.map(bearer) },
      })),
    };
  };
  type Policy = ReturnType<typeof policyWith>;
  const routesOf = (policy: Policy, defaults?: Readonly<Record<string, unknown>>) =>
    compileOpenShellCredentialPolicy(policy, defaults).credentialRoutes.map((route) => [
      route.binding.consumer.kind,
      route.binary,
      route.path,
    ]);
  const refused = (policy: Policy, label: string, defaults?: Readonly<Record<string, unknown>>) =>
    assert.throws(
      () => compileOpenShellCredentialPolicy(policy, defaults),
      /staged native credential policy is unsupported/i,
      label,
    );
  const l4 = (binary: string, host: string, from: number, to = from): DeploymentRequestMatch => ({
    binary,
    host,
    ports: [{ from, to }],
  });
  const host = request.host;
  const model = anyRoute(host, "/v1/responses");
  const modelRoute = ["model", ANY_EXECUTABLE, "/v1/responses"];

  // The compiled policy retains other ports and hosts, including a canonical IP
  // literal that cannot overlap the model hostname.
  for (const rule of [
    l4("/usr/bin/curl", host, 8443),
    l4("/usr/bin/curl", host, 80, 442),
    l4("/usr/bin/*", "other.example.com", 443),
    l4(ANY_EXECUTABLE, "10.24.37.66", 443),
  ]) {
    assert.deepEqual(routesOf(policyWith([model], [], [rule])), [modelRoute], JSON.stringify(rule));
  }
  for (const rules of [
    [l4("/usr/bin/curl", host, 443)],
    [l4("/usr/bin/curl", "*.openai.com", 443)],
    [l4("/usr/bin/curl", host, 443), l4("/usr/bin/wget", host, 443)],
  ]) {
    refused(policyWith([model], [], rules), JSON.stringify(rules));
  }
  // The Proxy selects a Provider by endpoint path. An executable-specific model
  // route cannot safely share the destination with an unrestricted transport rule.
  const pinnedModel: DeploymentRequestMatch = {
    binary: "/usr/local/bin/node",
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  refused(
    policyWith([pinnedModel], [], [l4("/usr/local/bin/node", host, 443)]),
    "pinned-binary model route with the same executable's L4 grant",
  );
  refused(
    policyWith([pinnedModel], [], [l4("/bin/sh", host, 443)]),
    "retained pinned-binary model route with unrelated L4 grant",
  );

  // Installation defaults on the model host and port do not refuse the model route; the render
  // takes that port of the model host away from them, so only the approved path stays reachable.
  const defaults = {
    baseline: {
      name: "baseline",
      binaries: [{ path: "/usr/bin/curl" }],
      endpoints: [
        { host, ports: [443] },
        { host: "other.example.com", ports: [443] },
      ],
    },
  };
  assert.deepEqual(routesOf(policyWith([model]), defaults), [modelRoute]);
  refused(policyWith([model]), "covering wildcard in the Installation defaults", {
    baseline: { ...defaults.baseline, endpoints: [{ host: "*.openai.com", ports: [443] }] },
  });

  // A direct binding on the model host keeps disjoint paths. Each path is bound to its own
  // Provider, so the model key never reaches the direct path and the direct key never
  // reaches the model path. Overlapping paths are refused, whatever the methods.
  const direct = (path: string): Bound => ({
    binding: directBinding,
    requests: [anyRoute(host, path, "GET")],
  });
  const beside = policyWith(
    [model],
    [direct("/v1/models")],
    [l4("/usr/bin/curl", host, 444), l4("/usr/bin/*", "tools.example.com", 443)],
  );
  const compiled = compileOpenShellCredentialPolicy(beside).credentialRoutes;
  assert.deepEqual(routesOf(beside), [
    modelRoute,
    ["credential_source", ANY_EXECUTABLE, "/v1/models"],
  ]);
  const providers = new Map(compiled.map(({ path, provider }) => [path, provider]));
  assert.equal(providers.size, 2);
  assert.notEqual(providers.get("/v1/responses"), providers.get("/v1/models"));
  for (const path of ["/v1/responses", "/v1/**"]) {
    refused(policyWith([model], [direct(path)]), `direct on the model path ${path}`);
  }
  // The render keeps every saved rule but port 443 of the model host, and binds each endpoint
  // path to its own Provider.
  const revisionWith = (
    deployment: Policy,
    additions: readonly SandboxNetworkGrant[],
    snapshotDefaults: SandboxPolicySnapshot["defaults"] = {},
  ) => ({
    ...completeSandboxRevision({
      id: "rev_model_any_shared",
      namespaceId: namespace.id,
      agentId: "agent_model_any_shared",
      sandboxDriverId: "sandbox",
      harness: { id: "codex", mode: "dedicated", version: "1", configuration: {} },
    }),
    sandboxPolicy: {
      driverId: "sandbox",
      implementation: "openshell",
      version: 1,
      defaults: snapshotDefaults,
      additions,
    },
    credentialDeployment: {
      ...deployment,
      driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "sandbox",
    },
  });
  const renderRules = (
    deployment: Policy,
    additions: readonly SandboxNetworkGrant[],
    snapshotDefaults: SandboxPolicySnapshot["defaults"] = {},
  ) => {
    const revision = revisionWith(deployment, additions, snapshotDefaults);
    return Object.values(
      record(
        stagedCredentialPolicies(
          { version: 1, network_policies: { ...snapshotDefaults } },
          revision,
          revision.sandboxPolicy,
        ).admitted.network_policies,
      ),
    )
      .map((value) => {
        const rule = record(value);
        return (rule.endpoints as Wire[]).map((endpoint) =>
          JSON.stringify([
            rule.binaries,
            endpoint.host,
            endpoint.ports,
            endpoint.path ?? null,
            record(endpoint.credential_binding ?? {}).provider ?? null,
          ]),
        );
      })
      .flat()
      .sort();
  };
  const additions: SandboxNetworkGrant[] = [
    { id: "model-curl", binary: "/usr/bin/curl", host, ports: [{ from: 443, to: 444 }] },
    {
      id: "tools",
      binary: "/usr/bin/*",
      host: "tools.example.com",
      ports: [{ from: 443, to: 443 }],
    },
  ];
  // Do not reopen a saved port that is missing from the frozen approval.
  assert.throws(
    () => renderRules(policyWith([model]), additions),
    /saved network additions differ/u,
  );
  assert.deepEqual(
    renderRules(beside, additions),
    [
      [[{ path: "/**" }], host, [443], "/v1/responses", providers.get("/v1/responses")],
      [[{ path: "/**" }], host, [443], "/v1/models", providers.get("/v1/models")],
      [[{ path: "/usr/bin/curl" }], host, [444], null, null],
      [[{ path: "/usr/bin/*" }], "tools.example.com", [443], null, null],
    ]
      .map((rule) => JSON.stringify(rule))
      .sort(),
  );
  // Installation defaults lose the model port of the model host and keep the rest.
  assert.deepEqual(
    renderRules(policyWith([model]), [], defaults),
    [
      [[{ path: "/**" }], host, [443], null, providers.get("/v1/responses")],
      [[{ path: "/usr/bin/curl" }], "other.example.com", [443], null, null],
    ]
      .map((rule) => JSON.stringify(rule))
      .sort(),
  );

  // A network grant can use a wildcard, but credential injection needs an exact Template host.
  for (const address of ["*.example.com", "127.0.0.1", "192.0.2.1", "10.0.0.01"]) {
    refused(policyWith([anyRoute(address, "/v1/responses")]), address);
  }
  // A private Template model route on a cluster-local host renders for every process too, and
  // the saved exact rule a live workflow keeps for that host loses its only port.
  const privateHost = "model.tenant.svc.cluster.local";
  const privateModel = anyRoute(privateHost, "/v1/responses");
  assert.deepEqual(
    renderRules(policyWith([privateModel]), [
      {
        id: "model-egress",
        binary: "/usr/local/bin/node",
        host: privateHost,
        ports: [{ from: 443, to: 443 }],
      },
    ]),
    [
      JSON.stringify([
        [{ path: "/**" }],
        privateHost,
        [443],
        null,
        compileOpenShellCredentialPolicy(policyWith([privateModel])).credentialRoutes[0]!.provider,
      ]),
    ],
  );

  // A Plugin REST route keeps the executable of its install beside the model route on the
  // model host, again only on disjoint paths.
  const { slack, restRoute, mcp } = pluginRoutes();
  assert.deepEqual(routesOf(policyWith([model], [restRoute(host, "/v2/items")])), [
    modelRoute,
    ["plugin", slack.binaryPath, "/v2/items"],
  ]);
  for (const path of ["/v1/responses", "/v1/**"]) {
    refused(policyWith([model], [restRoute(host, path)]), `Plugin REST ${path}`);
  }
  // A managed MCP route on its endpoint host beside a model route there: disjoint paths only.
  assert.deepEqual(routesOf(policyWith([anyRoute(slack.endpoint.host, "/v1/responses")], [mcp])), [
    ["model", ANY_EXECUTABLE, "/v1/responses"],
    ["plugin", slack.binaryPath, slack.endpoint.path],
  ]);
  refused(
    policyWith([anyRoute(slack.endpoint.host, slack.endpoint.path)], [mcp]),
    "managed MCP, same path",
  );
  // An unstripped L4 grant on the model host and port is refused whenever a Plugin or public
  // route coexists beside the any-executable model route, even for a different executable.
  refused(
    policyWith([model], [restRoute(host, "/v2/items")], [l4("/usr/bin/curl", host, 443)]),
    "any-executable model route + Plugin route + unstripped L4 grant",
  );
  const publicRequest: DeploymentRequestMatch = {
    binary: "/usr/local/bin/node",
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/v2/public" },
  };
  assert.deepEqual(
    compileOpenShellCredentialPolicy(policyWith([model], [], [publicRequest])).publicRoutes.map(
      ({ binary, path }) => [binary, path],
    ),
    [["/usr/local/bin/node", "/v2/public"]],
  );
  refused(
    policyWith([model], [], [l4("/usr/bin/curl", host, 443), publicRequest]),
    "any-executable model route + public route + unstripped L4 grant",
  );
});

function observeConfiguredPolicy(f: Awaited<ReturnType<typeof fixture>>, baseline: Wire) {
  // observeServing installs a model-only policy. Save the configured revision first, then
  // keep the creation baseline, loaded revision and credentialed serving copy separate.
  const status = f.state.policyStatus!;
  const loadedPolicy = structuredClone(record(status.revision).policy as Wire);
  const loadedVersion = status.active_version;
  f.observeServing();
  const effectivePolicy = structuredClone(loadedPolicy);
  for (const rule of Object.values(record(effectivePolicy.network_policies))) {
    for (const endpoint of (record(rule).endpoints as Wire[] | undefined) ?? []) {
      if (endpoint.credential_binding) {
        endpoint.provider_credentialed = true;
      }
    }
  }
  f.sandbox.spec.policy = structuredClone(baseline);
  Object.assign(record(f.state.policyStatus!.revision), {
    version: loadedVersion,
    policy: loadedPolicy,
  });
  f.state.policyStatus!.active_version = loadedVersion;
  Object.assign(f.state.config!, { version: loadedVersion, policy: effectivePolicy });
  record(f.sandbox.status.configuration_admission).policy_version = loadedVersion;
}

// A retained revision keeps the exact executable it was admitted with; it must still render,
// read back and withdraw beside revisions that name every executable.
for (const [label, directExecutable] of [
  ["every process", ANY_EXECUTABLE],
  ["a retained exact executable", "/usr/bin/curl"],
] as const) {
  test(`OpenShell supports direct credential_source coexistence with repository, live withdrawal in both orders, and OAuth renewal recipient checks (${label})`, (t) =>
    checkDirectCoexistence(t, directExecutable));
}

test("OpenShell preserves public Git reads and Read-only issue and PR families beside a disjoint direct Source through withdrawal", (t) =>
  checkDirectCoexistence(t, ANY_EXECUTABLE, { readOnly: true, publicReads: true }));

async function checkDirectCoexistence(
  t: TestContext,
  directExecutable: string,
  { readOnly = false, publicReads = false }: { readOnly?: boolean; publicReads?: boolean } = {},
) {
  const f = await fixture(t);
  const grants = [{ repository: "fixture/write", access: readOnly ? "read" : "write" }] as const;
  const publish = githubPullRequestCreationRequest("fixture/write");
  const metadata: DeploymentRequestMatch = {
    binary: ANY_EXECUTABLE,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/repos/fixture/write" },
  };
  const readPaths = [
    "/repos/fixture/write/issues",
    "/repos/fixture/write/pulls",
    "/repositories/74/issues",
    "/repositories/74/pulls",
  ];
  const reads = readPaths.map((base): DeploymentRequestMatch => ({
    binary: ANY_EXECUTABLE,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: `${base}/**` },
  }));
  const gitRequests = openShellRepositoryCredentialRequests(grants);
  const currentRequests = [...gitRequests, ...(readOnly ? reads : [publish])];
  // Recheck the saved policy against today's admission. Older revisions used curl
  // for the direct Source, individual Git executables, and gh for publication.
  const repoRequests: DeploymentRequestMatch[] =
    directExecutable === ANY_EXECUTABLE
      ? currentRequests
      : [
          ...RETAINED_GIT_EXECUTABLES.flatMap((binary) =>
            gitRequests.map(({ host, ports, requestPolicy }) => ({
              binary,
              host,
              ports,
              ...(requestPolicy && { requestPolicy }),
            })),
          ),
          { ...publish, binary: RETAINED_PULL_REQUEST_EXECUTABLE },
        ];
  const repository = {
    bindingRef: "repository",
    sourceRef: {
      kind: "credential_source" as const,
      id: "cs_github_repo",
      namespaceId: namespace.id,
    },
    consumer: { kind: "repository" as const },
    projection: { environment: "GITHUB_TOKEN" },
  };
  const directSourceId = "cs_direct_oauth";
  f.sourceVersions.set(repository.sourceRef.id, "gh-v1");
  f.sourceVersions.set(directSourceId, "direct-v1");
  const directBinding = {
    bindingRef: `credential_source:${directSourceId}`,
    sourceRef: {
      kind: "credential_source" as const,
      id: directSourceId,
      namespaceId: namespace.id,
    },
    consumer: { kind: "credential_source" as const },
    projection: { environment: "GITHUB_DIRECT_TOKEN" },
  };
  // The direct Source uses a disjoint path on the same host and port as the repository.
  const directRequest: DeploymentRequestMatch = {
    binary: directExecutable,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/user" },
  };
  const authorization = { header: "authorization" as const };
  const directRule = { ...directRequest, presentation: authorization };
  const defaults = repositoryDefaults(publicReads);
  const baseline = { version: 1, network_policies: defaults };
  const repoPolicy = admitRepositoryNetworkPolicy(grants, grants)!;
  const repositoryCredentials = {
    authorization: "credential_source" as const,
    driver: { id: "repo", implementation: "github" },
    bindings: [
      {
        repositoryRef: "74",
        backendId: "github-backend",
        profile: "github-repository" as const,
        grant: { providerInstanceId: "github-provider", repositoryId: "74", grantId: "fixture" },
      },
    ],
  };
  const context: CredentialDeploymentContext = {
    ...f.context,
    revision: {
      ...f.context.revision,
      ...(readOnly && { repositoryCredentials }),
      sandboxPolicy: {
        driverId: "sandbox",
        implementation: "openshell",
        version: 1,
        defaults,
        additions: [
          {
            id: "direct-github-api",
            binary: "/usr/bin/curl",
            host: "api.github.com",
            ports: [{ from: 443, to: 443 }],
          },
        ],
        repositoryNetworkPolicy: repoPolicy,
      },
      credentialDeployment: {
        ...f.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: [request, ...repoRequests, metadata, directRequest] },
        bindings: [
          { ...binding, injectionPolicy: injection },
          {
            ...repository,
            injectionPolicy: { allowedRequests: repoRequests.map(githubCredentialRule) },
          },
          { ...directBinding, injectionPolicy: { allowedRequests: [directRule] } },
        ],
      },
    },
  };

  // A direct Source can also use github.com itself. Git revalidation must distinguish
  // its exact request from an extra network grant or a route into the repository.
  const policy = context.revision.credentialDeployment!;
  const currentRules = currentRequests.map(githubCredentialRule);
  const approved = (candidate: typeof policy, rules = currentRules) =>
    stagedRepositoryRequestsApproved(candidate, repository.bindingRef, rules);
  const withDirectPath = (path: string, host = "github.com") => {
    const route: DeploymentRequestMatch = {
      ...directRequest,
      host,
      requestPolicy: { type: "http", method: "GET", path },
    };
    return {
      ...policy,
      networkAccessPolicy: { allowed: [request, ...repoRequests, metadata, route] },
      bindings: policy.bindings.map((entry) =>
        entry.bindingRef === directBinding.bindingRef
          ? {
              ...entry,
              injectionPolicy: { allowedRequests: [{ ...route, presentation: authorization }] },
            }
          : entry,
      ),
    };
  };
  const disjoint = withDirectPath("/user");
  assert.equal(approved(disjoint), true);
  if (!readOnly) {
    // The older publication-only revision stays valid when a new deployment would add reads.
    assert.equal(approved(disjoint, [...currentRules, ...reads.map(githubCredentialRule)]), true);
    const frozen = compileOpenShellCredentialPolicy(
      disjoint,
      context.revision.sandboxPolicy!.defaults,
    );
    assert.ok(
      !frozen.credentialRoutes.some(
        (r) => r.path.endsWith("/issues/**") || r.path.endsWith("/pulls/**"),
      ),
    );
  }
  assert.equal(approved(withDirectPath("/fixture/write.git/**")), false, "overlaps Git");
  assert.equal(approved({ ...disjoint, bindings: policy.bindings }), false, "unbound route");
  assert.equal(
    approved(disjoint, gitRequests.map(githubCredentialRule)),
    false,
    "lost repository API access",
  );

  // openShellRepositoryDeploymentPolicy allows api.github.com:443 addition replaced by directBinding,
  // including when active routes only retain repository (after directBinding withdrawal), while
  // still refusing an unreplaced L4 addition (wildcard or extra binary on api.github.com).
  const allRoutes = compileOpenShellCredentialPolicy(
    context.revision.credentialDeployment!,
    context.revision.sandboxPolicy!.defaults,
  ).credentialRoutes;
  const gitExecutables = allRoutes
    .filter(({ host }) => host === "github.com")
    .map(({ binary }) => binary);
  assert.deepEqual(
    [...new Set(gitExecutables)].sort(),
    directExecutable === ANY_EXECUTABLE ? [ANY_EXECUTABLE] : [...RETAINED_GIT_EXECUTABLES].sort(),
  );
  const fullCombined = openShellRepositoryDeploymentPolicy(context.revision, baseline, allRoutes);
  if (readOnly) {
    const endpoints = Object.values(record(fullCombined.combined.network_policies)).flatMap(
      (rule) => (record(rule).endpoints as Wire[] | undefined) ?? [],
    );
    for (const base of readPaths) {
      const paths = [base, `${base}/**`];
      const endpoint = endpoints.find((item) => item.path === paths[1])!;
      assert.deepEqual(
        endpoint.rules,
        paths.map((path) => ({ allow: { method: "GET", path } })),
      );
      assert.deepEqual(
        endpoint.deny_rules,
        paths.map((path) => ({ method: "HEAD", path })),
      );
      assert.throws(
        () => compileOpenShellCredentialPolicy(withDirectPath(`${base}/13`, "api.github.com")),
        /staged native credential policy is unsupported/,
      );
    }
    assert.throws(
      () => compileOpenShellCredentialPolicy(policy, undefined, true),
      /staged native credential policy is unsupported/,
    );
    // The frozen requests must agree with the immutable repository binding, even when
    // the network and injection policies agree with each other.
    const saved = repositoryCredentials.bindings[0]!;
    assert.throws(
      () =>
        narrowOpenShellRepositoryRoutes(
          {
            ...context.revision,
            repositoryCredentials: {
              ...repositoryCredentials,
              bindings: [{ ...saved, grant: { ...saved.grant, repositoryId: "75" } }],
            },
          },
          allRoutes,
        ),
      /admitted repository credential policy is unsupported/,
    );
  }
  // One saved rule has both address scopes. Removing the direct API port must
  // retain the public-only restriction on its neighbors and the exact grant on 445.
  const snapshot = context.revision.sandboxPolicy!;
  const { id, host, binary } = snapshot.additions[0]!;
  const rangedRevision = {
    ...context.revision,
    sandboxPolicy: {
      ...snapshot,
      additions: [{ id, host, binary, ports: [{ from: 442, to: 445 }] }],
      publicOnlyAdditions: [{ id, ports: [{ from: 442, to: 444 }] }],
    },
    credentialDeployment: {
      ...policy,
      networkAccessPolicy: {
        allowed: [
          { binary, host, ports: [{ from: 445, to: 445 }] },
          {
            binary,
            host,
            ports: [
              { from: 442, to: 442 },
              { from: 444, to: 444 },
            ],
          },
          ...policy.networkAccessPolicy.allowed,
        ],
      },
    },
  };
  const ranged = openShellRepositoryDeploymentPolicy(rangedRevision, baseline, allRoutes);
  const checkOrdinary = (network: unknown) => {
    const retained = Object.entries(record(network)).flatMap(([name, rule]) =>
      ((record(rule).endpoints as Wire[] | undefined) ?? [])
        .filter((endpoint) => endpoint.host === host && endpoint.path === undefined)
        .map(({ ports }) => ({ name, ports })),
    );
    assert.equal(retained.length, 2);
    assert.deepEqual(retained.find(({ name }) => name === `oce-agent-${id}`)?.ports, [445]);
    assert.deepEqual(
      retained.find(({ name }) => /^oce-staged-extra-.*\.public$/u.test(name))?.ports,
      [442, 444],
    );
  };
  checkOrdinary(ranged.idle.network_policies);
  checkOrdinary(ranged.combined.network_policies);
  const directCombinedEndpoint = Object.values(record(fullCombined.combined.network_policies))
    .flatMap((rule) => (record(rule).endpoints as Wire[] | undefined) ?? [])
    .find((endpoint) => endpoint.host === "api.github.com" && endpoint.path === "/user")!;
  assert.deepEqual(directCombinedEndpoint.deny_rules, [{ method: "HEAD", path: "/user" }]);
  // Active routes after directBinding withdrawal still compose without false overlap error.
  const withoutDirectRoutes = allRoutes.filter(
    ({ binding: candidate }) => candidate.bindingRef !== directBinding.bindingRef,
  );
  const afterDirectRemovalPolicy = openShellRepositoryDeploymentPolicy(
    rangedRevision,
    baseline,
    withoutDirectRoutes,
  );
  checkOrdinary(afterDirectRemovalPolicy.combined.network_policies);
  assert.equal(
    Object.values(record(afterDirectRemovalPolicy.combined.network_policies))
      .flatMap((rule) => (record(rule).endpoints as Wire[] | undefined) ?? [])
      .some((endpoint) => endpoint.path === "/user"),
    false,
  );
  // An unreplaced wildcard addition on api.github.com is still rejected. An exact addition for
  // another executable is replaced only by a direct route that every process may use.
  const withAddition = (addition: SandboxNetworkGrant) => () =>
    openShellRepositoryDeploymentPolicy(
      {
        ...context.revision,
        sandboxPolicy: {
          ...context.revision.sandboxPolicy!,
          additions: [...context.revision.sandboxPolicy!.additions, addition],
        },
      },
      baseline,
      allRoutes,
    );
  const port443 = [{ from: 443, to: 443 }];
  assert.throws(
    withAddition({ id: "wildcard", binary: "/usr/bin/curl", host: "*.github.com", ports: port443 }),
    /wildcard network rule covers a direct credential host/i,
  );
  const otherExecutable = withAddition({
    id: "rogue-wget",
    binary: "/usr/bin/wget",
    host: "api.github.com",
    ports: port443,
  });
  if (directExecutable === ANY_EXECUTABLE) {
    assert.doesNotThrow(otherExecutable);
  } else {
    assert.throws(otherExecutable, /overlaps the Repository credential route/i);
  }

  // Configure all three bindings on the Sandbox and verify live withdrawal preserves repository + model.
  f.sandbox.spec.policy = structuredClone(fullCombined.idle);
  f.state.policyStatus = {
    revision: { version: 1, status: "POLICY_STATUS_LOADED", policy: fullCombined.idle },
    active_version: 1,
  };
  await f.proxy.configureDeployment(context, {
    ...configuration,
    bindings: [
      f.suppliedBinding,
      {
        bindingRef: repository.bindingRef,
        resolveCredential: async () => ({ credential: "synthetic-gh-token", version: "gh-v1" }),
      },
      {
        bindingRef: directBinding.bindingRef,
        resolveCredential: async () => ({
          credential: "synthetic-direct-oauth-v1",
          version: "direct-v1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      },
    ],
  });
  const modelProviderName = openShellProviderName(binding.sourceRef.id);
  const repoProviderName = openShellProjectedCredentialProviderName(
    repository.sourceRef.id,
    repository.projection.environment,
  );
  const directProviderName = openShellProjectedCredentialProviderName(
    directBinding.sourceRef.id,
    directBinding.projection.environment,
  );
  assert.deepEqual(
    [...(f.sandbox.spec.providers ?? [])].sort(),
    [directProviderName, modelProviderName, repoProviderName].sort(),
  );

  observeConfiguredPolicy(f, fullCombined.idle);

  // Model the live grant and withdrawal state independently of the persisted Provider.
  let directRenewalAuthorized = true;
  const directActiveRefs = new Set([
    binding.bindingRef,
    repository.bindingRef,
    directBinding.bindingRef,
  ]);
  f.proxy.bindSourceRevisionResolver(async (sourceRef, agentId, revisionId) => {
    assert.deepEqual(sourceRef, directBinding.sourceRef);
    assert.equal(agentId, context.revision.agentId);
    assert.equal(revisionId, context.revision.id);
    if (!directRenewalAuthorized) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    return { revision: context.revision, activeBindingRefs: directActiveRefs };
  });
  // Prepare status readback for the direct provider copy.
  const directProvider = f.state.additionalProviders.get(directProviderName)!;
  const directStatus = structuredClone(f.state.providerStatus!);
  record(directStatus.receipt).provider = directProviderName;
  Object.assign(record(record(directStatus.receipt).desired), {
    provider_id: directProvider.metadata.id,
    provider_resource_version: directProvider.metadata.resource_version,
  });
  f.state.additionalProviderStatuses.set(directProviderName, directStatus);

  let oauthResolveCount = 0;
  const renew = (version: string, duringResolution?: () => void) =>
    f.proxy.notifyCredentialUpdated(
      { sourceRef: directBinding.sourceRef, version },
      async () => {
        oauthResolveCount += 1;
        duringResolution?.();
        return {
          credential: `synthetic-oauth-${version}`,
          version,
          expiresAt: new Date(Date.now() + 7_200_000).toISOString(),
        };
      },
      t.signal,
    );
  await renew("direct-v2");
  assert.equal(oauthResolveCount, 1);
  assert.equal(f.state.updates.length, 1);

  // Deny before resolving when IAM or a pending withdrawal already excludes the recipient.
  directRenewalAuthorized = false;
  await assert.rejects(renew("direct-v3"), OpenShellCredentialDeliveryRefusedError);
  assert.equal(oauthResolveCount, 1);
  directRenewalAuthorized = true;
  directActiveRefs.delete(directBinding.bindingRef);
  await assert.rejects(renew("direct-v3"), OpenShellCredentialDeliveryRefusedError);
  assert.equal(oauthResolveCount, 1);

  // Withdrawal can also become pending while TokenService resolves the next version.
  directActiveRefs.add(directBinding.bindingRef);
  await assert.rejects(
    renew("direct-v3", () => {
      directActiveRefs.delete(directBinding.bindingRef);
    }),
    OpenShellCredentialDeliveryRefusedError,
  );
  assert.equal(oauthResolveCount, 2);
  assert.equal(f.state.updates.length, 1, "withdrawal during resolution must prevent the write");

  // A matching OAuth retry must also notice a withdrawal during resolution, before reading READY.
  directActiveRefs.add(directBinding.bindingRef);
  await renew("direct-v2");
  const beforeRetry = f.state.statusReads.length;
  await assert.rejects(
    renew("direct-v2", () => {
      directActiveRefs.delete(directBinding.bindingRef);
    }),
    OpenShellCredentialDeliveryRefusedError,
  );
  assert.equal(f.state.statusReads.length, beforeRetry);
  assert.equal(f.state.updates.length, 1);

  // A staged recipient needs no serving receipt until it activates. Both inventories see
  // it staged, then the first GetSandbox observes activation with the same Provider version.
  const serving = f.sandbox.status;
  const staged = { phase: "SANDBOX_PHASE_PROVISIONING", configuration_activated: false };
  f.sandbox.status = staged;
  await renew("direct-v2");
  assert.equal(f.state.statusReads.length, beforeRetry);
  for (const withdraw of [false, true]) {
    f.sandbox.status = staged;
    directActiveRefs.add(directBinding.bindingRef);
    f.state.onNextSandboxRead = () => {
      f.sandbox.status = serving;
      if (withdraw) {
        directActiveRefs.delete(directBinding.bindingRef);
      }
    };
    const reads = f.state.statusReads.length;
    if (withdraw) {
      await assert.rejects(renew("direct-v2"), OpenShellCredentialDeliveryRefusedError);
    } else {
      await renew("direct-v2");
    }
    assert.equal(f.state.statusReads.length, reads + 1);
    assert.equal(f.state.updates.length, 1, "a matching retry must never rewrite the Provider");
  }

  // Live withdrawal of directBinding removes ONLY its route and detaches ONLY its Provider,
  // preserving repository and model without stopping the Agent!
  await f.proxy.removeDeployment(context, {
    targetRef: configuration.targetRef,
    bindingRefs: [directBinding.bindingRef],
  });
  assert.deepEqual(
    [...(f.sandbox.spec.providers ?? [])].sort(),
    [modelProviderName, repoProviderName].sort(),
  );
  const remaining = Object.values(
    record(record(f.state.policyStatus.revision).policy).network_policies as Wire,
  ).flatMap((rule) =>
    ((record(rule).endpoints as Wire[] | undefined) ?? []).map((endpoint) => ({
      endpoint,
      binaries: record(rule).binaries,
    })),
  );
  assert.equal(
    remaining.some(({ endpoint }) => endpoint.path === "/user"),
    false,
  );
  if (!readOnly) {
    // Removing the direct Source must preserve the revision's publication selector.
    const publication = remaining.filter(
      ({ endpoint }) => endpoint.path === publish.requestPolicy.path,
    );
    assert.equal(publication.length, 1);
    assert.deepEqual(publication[0]!.binaries, [
      {
        path:
          directExecutable === ANY_EXECUTABLE ? ANY_EXECUTABLE : RETAINED_PULL_REQUEST_EXECUTABLE,
      },
    ]);
    assert.equal(record(publication[0]!.endpoint.credential_binding).provider, repoProviderName);
  }

  // OpenShell keeps creation baseline in Sandbox.spec across policy updates; restore it before
  // withdrawing repository second, leaving model running live.
  f.sandbox.spec.policy = structuredClone(fullCombined.idle);
  await f.proxy.removeDeployment(context, {
    targetRef: configuration.targetRef,
    bindingRefs: [repository.bindingRef],
  });
  assert.deepEqual(f.sandbox.spec.providers, [modelProviderName]);

  // After Git detaches, even matching loaded and effective policies cannot add or
  // remove the revision's public Git access while the model continues serving.
  observeConfiguredPolicy(f, fullCombined.idle);
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), { state: "ready" });
  for (const policy of [record(f.state.policyStatus!.revision).policy, f.state.config!.policy]) {
    const networks = record(record(policy).network_policies);
    if (Object.hasOwn(defaults, PUBLIC_GIT_READ_RULE_NAME)) {
      Reflect.deleteProperty(networks, PUBLIC_GIT_READ_RULE_NAME);
    } else {
      networks[PUBLIC_GIT_READ_RULE_NAME] = publicGitReadRule();
    }
  }
  assert.deepEqual(await f.proxy.getDeploymentStatus(context, configuration), {
    state: "failed",
    code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
  });

  // Verify the reverse withdrawal order (repository first, then directBinding second) on a fresh
  // Sandbox also preserves live execution and detaches only the selected Provider each step.
  const f2 = await fixture(t);
  f2.sourceVersions.set(repository.sourceRef.id, "gh-v1");
  f2.sourceVersions.set(directSourceId, "direct-v1");
  const context2: CredentialDeploymentContext = {
    ...f2.context,
    revision: {
      ...f2.context.revision,
      ...(readOnly && { repositoryCredentials }),
      sandboxPolicy: context.revision.sandboxPolicy!,
      credentialDeployment: context.revision.credentialDeployment!,
    },
  };
  f2.sandbox.spec.policy = structuredClone(fullCombined.idle);
  f2.state.policyStatus = {
    revision: { version: 1, status: "POLICY_STATUS_LOADED", policy: fullCombined.idle },
    active_version: 1,
  };
  await f2.proxy.configureDeployment(context2, {
    ...configuration,
    bindings: [
      f2.suppliedBinding,
      {
        bindingRef: repository.bindingRef,
        resolveCredential: async () => ({ credential: "synthetic-gh-token-2", version: "gh-v1" }),
      },
      {
        bindingRef: directBinding.bindingRef,
        resolveCredential: async () => ({
          credential: "synthetic-direct-oauth-2",
          version: "direct-v1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      },
    ],
  });
  observeConfiguredPolicy(f2, fullCombined.idle);
  await f2.proxy.removeDeployment(context2, {
    targetRef: configuration.targetRef,
    bindingRefs: [repository.bindingRef],
  });
  assert.deepEqual(
    [...(f2.sandbox.spec.providers ?? [])].sort(),
    [directProviderName, modelProviderName].sort(),
  );
  f2.sandbox.spec.policy = structuredClone(fullCombined.idle);
  await f2.proxy.removeDeployment(context2, {
    targetRef: configuration.targetRef,
    bindingRefs: [directBinding.bindingRef],
  });
  assert.deepEqual(f2.sandbox.spec.providers, [modelProviderName]);

  // Verify model and direct (no repository) live withdrawal routes through
  // sandbox.withdrawStagedCredentialRoute and detaches only the direct Provider.
  const f3 = await fixture(t);
  f3.sourceVersions.set(directSourceId, "direct-v1");
  const directOnlyContext: CredentialDeploymentContext = {
    ...f3.context,
    revision: {
      ...f3.context.revision,
      credentialDeployment: {
        ...f3.context.revision.credentialDeployment!,
        networkAccessPolicy: { allowed: [request, directRequest] },
        bindings: [
          { ...binding, injectionPolicy: injection },
          { ...directBinding, injectionPolicy: { allowedRequests: [directRule] } },
        ],
      },
    },
  };
  await f3.proxy.configureDeployment(directOnlyContext, {
    ...configuration,
    bindings: [
      f3.suppliedBinding,
      {
        bindingRef: directBinding.bindingRef,
        resolveCredential: async () => ({
          credential: "synthetic-direct-static-v1",
          version: "direct-v1",
        }),
      },
    ],
  });
  await f3.proxy.removeDeployment(directOnlyContext, {
    targetRef: configuration.targetRef,
    bindingRefs: [directBinding.bindingRef],
  });
  assert.deepEqual(f3.state.routeWithdrawals, [
    { sandboxId: configuration.targetRef.sandboxId, bindingRef: directBinding.bindingRef },
  ]);
  assert.deepEqual(f3.sandbox.spec.providers, [modelProviderName]);
}

test("staged OpenShell Proxy preserves typed resolver authorization and authority refusals", async (t) => {
  for (const scenario of [
    {
      name: "CredentialDeploymentAuthorizationError",
      error: new CredentialDeploymentAuthorizationError(),
      expected: CredentialDeploymentAuthorizationError,
    },
    {
      name: "RepositoryCredentialAuthorityError",
      error: new RepositoryCredentialAuthorityError("AUTHORIZATION_DENIED"),
      expected: RepositoryCredentialAuthorityError,
    },
    {
      name: "WorkClaimLostError",
      error: new WorkClaimLostError(),
      expected: WorkClaimLostError,
    },
    {
      name: "untyped resolver failure",
      error: new Error("custody read failed"),
      expected: OpenShellCredentialDeliveryRefusedError,
    },
  ]) {
    await t.test(scenario.name, async (sub) => {
      const f = await fixture(sub);
      await assert.rejects(
        f.configure({
          bindings: [
            {
              bindingRef: binding.bindingRef,
              resolveCredential: async () => {
                throw scenario.error;
              },
            },
          ],
        }),
        (error: unknown) => {
          assert.ok(error instanceof scenario.expected);
          if (scenario.expected !== OpenShellCredentialDeliveryRefusedError) {
            assert.equal(error, scenario.error);
          }
          return true;
        },
      );
      assert.equal(f.state.provider, undefined);
      assert.equal(f.state.creates.length, 0);
      assert.equal(f.state.attaches.length, 0);
    });
  }
});

test("OpenShell admits GitHub Actions downloads by default for actions:read, groups them into one GET-only rule, supports opt-out, and removes them on repository withdrawal", async (t) => {
  const f = await fixture(t);
  const makeSandbox = (deploymentNetworkGrants?: boolean) =>
    new ManagedOpenShellSandbox(
      {
        gateway: {},
        kubernetes: {
          serviceAccount: { mode: "gatewayConfigured" },
          sandboxDataMount: {
            subPath: "workspace",
            mountPath: "/sandbox/oce/workspace",
            readOnly: false,
          },
          userNamespaces: false,
        },
        policy: {
          process: { runAsUser: "1000", runAsGroup: "1000" },
          networkPolicies: [
            {
              name: "baseline",
              binaries: [{ path: "/usr/bin/env" }],
              endpoints: [
                { host: "baseline.example.test", ports: [443], protocol: "tcp", tls: "skip" },
              ],
            },
          ],
          ...(deploymentNetworkGrants === undefined ? {} : { deploymentNetworkGrants }),
        },
      },
      { id: "sandbox", backend: f.backend },
    );
  const defaultSandbox = makeSandbox();
  const optOutSandbox = makeSandbox(false);
  const deploymentGrants = githubActionsDownloadGrants("/usr/local/bin/gh");
  // OpenShell may treat host gateway aliases as trusted and its glob engine can
  // match literal addresses. Refuse those policies before provisioning a Sandbox.
  for (const host of [
    "host.openshell.internal",
    "*.docker.internal",
    "*.*.*.*",
    "127.0.0.1",
    "169.254.0.2",
  ]) {
    assert.throws(
      () =>
        defaultSandbox.admitNetworkPolicy(
          [{ id: "denied", binary: ANY_EXECUTABLE, host, ports: [{ from: 8080, to: 8080 }] }],
          1,
        ),
      { name: "ConfigurationValidationError" },
    );
  }
  const patternGrant = { ...deploymentGrants[0]!, host: "assets-*.downloads.example.test" };
  assert.equal(
    defaultSandbox.admitNetworkPolicy([], 1, undefined, { deploymentGrants: [patternGrant] })
      .deploymentGrants?.[0]?.host,
    patternGrant.host,
  );
  for (const host of [
    "assets-**.example.test",
    "assets-?*.example.test",
    "assets-*.example..test",
  ]) {
    assert.throws(
      () =>
        defaultSandbox.admitNetworkPolicy([], 1, undefined, {
          deploymentGrants: [{ ...patternGrant, host }],
        }),
      { name: host.includes("**") ? "Error" : "ConfigurationValidationError" },
    );
  }

  assert.throws(() => defaultDeploymentSandboxPolicy(undefined, 1, { deploymentGrants }), {
    name: "ResourceStateConflictError",
  });
  const ordinary = Array.from({ length: 16_384 }, (_, index) => ({
    id: `ordinary-${index}`,
    binary: "/usr/bin/curl",
    host: `ordinary-${index}.example.test`,
    ports: [{ from: 443, to: 443 }],
  }));
  // Per-destination address limits must fit in the native serialized policy, even
  // when the public contract accepts a larger number of additions.
  assert.throws(
    () => defaultSandbox.admitNetworkPolicy(ordinary, 1, undefined, { deploymentGrants }),
    { name: "ConfigurationValidationError" },
  );
  const admittedNetwork = defaultSandbox.admitNetworkPolicy(ordinary.slice(0, 5), 1, undefined, {
    deploymentGrants,
  });
  assert.equal(admittedNetwork.additions.length, 5);
  assert.equal(admittedNetwork.deploymentGrants?.length, 2);
  assert.throws(
    () =>
      defaultSandbox.admitNetworkPolicy(
        [...ordinary, { ...ordinary[0]!, id: "ordinary-16384" }],
        1,
        undefined,
        { deploymentGrants },
      ),
    { name: "ConfigurationValidationError" },
  );
  assert.throws(
    () =>
      defaultSandbox.admitNetworkPolicy([], 1, undefined, {
        deploymentGrants: deploymentGrants.map((grant) => ({ ...grant, subject: "agent" })),
      }),
    { name: "Error", message: "Invalid deployment network grant." },
  );

  const makeRegistry = (permissions: Record<string, string>): GitHubRepositoryRegistry => ({
    version: 1,
    backendId: "github-backend",
    providerInstanceId: "github-provider",
    appId: "12345",
    githubInstallationId: "67890",
    maximumDurationSeconds: 600,
    repositories: [
      {
        repositoryRef: "app",
        repositoryId: "1001",
        repository: "acme/app",
        namespaces: [
          {
            namespaceId: namespace.id,
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions,
          },
        ],
      },
    ],
  });
  const makeSource = (
    permissions: Record<string, string>,
  ): GitHubAppInstallationCredentialSource => ({
    id: "cs_repo",
    namespaceId: namespace.id,
    name: "Repo Source",
    type: "github-app-installation",
    tokenServiceInstanceId: "tokens",
    credentialClientId: "client-1",
    state: "ready",
    createdAt: "2026-11-20T00:00:00Z",
    scope: {
      appId: "12345",
      installationId: "67890",
      repositories: [{ repositoryId: "1001", repository: "acme/app" }],
      permissions,
    },
  });
  const grants = [{ repository: "acme/app", access: "read" as const }];
  const ceiling = [{ repository: "acme/app", access: "read" as const }];

  // Without actions permission, no uncredentialed Actions download bundle is admitted.
  const noActionsPerms = { metadata: "read", contents: "read" };
  const noActionsReg = makeRegistry(noActionsPerms);
  const noActionsBinding = resolveGitHubRepositoryBinding(noActionsReg, {
    namespaceId: namespace.id,
    repositoryRef: "app",
    profile: "github-repository",
  });
  const withoutActions = admitGitHubRepositoryCredentials(noActionsReg, {
    namespaceId: namespace.id,
    source: makeSource(noActionsPerms),
    bindings: [noActionsBinding],
    grants,
    ceiling,
    sandbox: defaultSandbox,
  });
  assert.ok(withoutActions);
  assert.equal(withoutActions.deploymentNetworkGrants, undefined);
  assert.deepEqual(
    withoutActions.credentialRequests.filter(({ host }) => host === "api.github.com"),
    authenticatedMetadata("acme/app"),
  );

  // With actions: read, all 2 hosts are admitted by default (without sandboxNetworkPolicyCeiling).
  const actionsPerms = { metadata: "read", contents: "read", actions: "read" };
  const actionsReg = makeRegistry(actionsPerms);
  const actionsBinding = resolveGitHubRepositoryBinding(actionsReg, {
    namespaceId: namespace.id,
    repositoryRef: "app",
    profile: "github-repository",
  });
  const withActions = admitGitHubRepositoryCredentials(actionsReg, {
    namespaceId: namespace.id,
    source: makeSource(actionsPerms),
    bindings: [actionsBinding],
    grants,
    ceiling,
    sandbox: defaultSandbox,
  });
  assert.ok(withActions);
  assert.equal(withActions.deploymentNetworkGrants?.length, 2);
  // The Agent must obtain signed log/artifact redirects with its own repository
  // credential before the separate credential-free storage grants can be used.
  const actionsApiRequests = withActions.credentialRequests.filter(
    ({ host }) => host === "api.github.com",
  );
  assert.deepEqual(actionsApiRequests.slice(0, 27), authenticatedMetadata("acme/app"));
  assert.deepEqual(
    actionsApiRequests.slice(27).map(({ binary, requestPolicy }) => ({ binary, requestPolicy })),
    ["runs", "jobs", "artifacts"].map((resource) => ({
      binary: "/usr/local/bin/gh",
      requestPolicy: {
        type: "http",
        method: "GET",
        path: `/repos/acme/app/actions/${resource}/**`,
      },
    })),
  );

  // A Namespace and an Agent must both permit the same repository. In particular,
  // allowing the Namespace on one and the Agent on another must not enable storage.
  const deny = { apiLimits: { default: "none" as const } };
  const first = actionsReg.repositories[0]!;
  const second = {
    ...first,
    repositoryRef: "peer",
    repository: "acme/peer",
    repositoryId: "1002",
    namespaces: [{ ...first.namespaces[0]!, ...deny }],
  };
  const paired = { ...actionsReg, repositories: [first, second] };
  const pairedSource = makeSource(actionsPerms);
  const registered = [
    { repository: "acme/app", repositoryId: "1001" },
    { repository: "acme/peer", repositoryId: "1002" },
  ];
  const pairedInput = {
    namespaceId: namespace.id,
    source: { ...pairedSource, scope: { ...pairedSource.scope, repositories: registered } },
    bindings: paired.repositories.map(({ repositoryRef }) =>
      resolveGitHubRepositoryBinding(paired, {
        namespaceId: namespace.id,
        repositoryRef,
        profile: "github-repository",
      }),
    ),
    ceiling: registered.map(({ repository }) => ({ repository, access: "read" as const })),
    sandbox: defaultSandbox,
  };
  const app = pairedInput.ceiling[0]!;
  const peer = pairedInput.ceiling[1]!;
  const destinations = (
    selected: ReadonlyArray<typeof app & { apiLimits?: { default: "none" } }>,
  ) => {
    const result = admitGitHubRepositoryCredentials(paired, {
      ...pairedInput,
      grants: selected,
    });
    assert.ok(result);
    assert.ok(result.credentialRequests.length > 0);
    assert.deepEqual(
      result.credentialRequests
        .filter(({ host }) => host === "api.github.com")
        .map(({ requestPolicy }) => requestPolicy?.path),
      selected.some(
        ({ repository, apiLimits }) => repository === "acme/app" && apiLimits?.default !== "none",
      )
        ? [
            ...metadataPaths("acme/app"),
            ...["runs", "jobs", "artifacts"].map(
              (resource) => `/repos/acme/app/actions/${resource}/**`,
            ),
          ]
        : [],
      "only the same verified repository permitted by Namespace and Agent receives API credentials",
    );
    return result.deploymentNetworkGrants?.length ?? 0;
  };
  assert.deepEqual(
    {
      namespaceNone: destinations([peer]),
      agentNone: destinations([{ ...app, ...deny }]),
      disjoint: destinations([{ ...app, ...deny }, peer]),
      shared: destinations([app, peer]),
    },
    { namespaceNone: 0, agentNone: 0, disjoint: 0, shared: 2 },
  );

  await t.test(
    "shared GitHub admission derives routes without endpoint entries and limits new Actions grants",
    () => {
      const box = (downloads?: boolean) => {
        const options = boxSelection(kubernetesNamespaceName(namespace.id), "amd64");
        return new StrandsBoxSandboxDriver(
          {
            ...options,
            policy: {
              networkPolicies: [],
              ...(downloads === undefined ? {} : { deploymentNetworkGrants: downloads }),
            },
          },
          { ...managedBoxSelection, id: "strands-box-sandbox" },
        );
      };
      const permissions = {
        ...actionsPerms,
        contents: "write",
        issues: "write",
        pull_requests: "write",
      };
      const baseRegistry = makeRegistry(permissions);
      const rich = {
        ...baseRegistry,
        live: true as const,
        repositoryReads: true as const,
        repositories: baseRegistry.repositories.map((repository) => ({
          ...repository,
          namespaces: repository.namespaces.map((policy) => ({
            ...policy,
            apiLimits: { issues: "write" as const, pull_requests: "write" as const },
          })),
        })),
      };
      const richInput = {
        namespaceId: namespace.id,
        source: makeSource(permissions),
        bindings: [
          resolveGitHubRepositoryBinding(rich, {
            namespaceId: namespace.id,
            repositoryRef: "app",
            profile: "github-repository",
          }),
        ],
        grants: [{ repository: "acme/app", access: "write" as const }],
        ceiling: [{ repository: "acme/app", access: "write" as const }],
      };
      const os = admitGitHubRepositoryCredentials(rich, { ...richInput, sandbox: defaultSandbox });
      const wholeAgent = admitGitHubRepositoryCredentials(rich, {
        ...richInput,
        sandbox: box(),
      });
      assert.ok(os && wholeAgent);
      assert.equal(
        os.credentialRequests.find(
          ({ requestPolicy }) =>
            requestPolicy?.type === "http" &&
            requestPolicy.method === "POST" &&
            requestPolicy.path === "/repos/acme/app/pulls",
        )?.binary,
        ANY_EXECUTABLE,
      );
      assert.deepEqual(os.publicRepositoryMetadataRequests, [
        {
          binary: ANY_EXECUTABLE,
          host: "api.github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "GET", path: "/repos/acme/app" },
        },
      ]);
      assert.deepEqual(
        wholeAgent.publicRepositoryMetadataRequests,
        os.publicRepositoryMetadataRequests,
      );
      assert.ok(
        wholeAgent.credentialRequests.every(
          (request) => request.binary === ANY_EXECUTABLE && !Object.hasOwn(request, "subject"),
        ),
      );
      const requests = (value: typeof wholeAgent) =>
        value.credentialRequests.map(({ host, ports, requestPolicy, presentation }) => ({
          host,
          ports,
          requestPolicy,
          presentation,
        }));
      assert.deepEqual(requests(wholeAgent), requests(os));
      const operations = wholeAgent.credentialRequests.map(
        ({ requestPolicy }) =>
          `${requestPolicy?.type === "http" ? requestPolicy.method : ""} ${requestPolicy?.path}`,
      );
      for (const expected of [
        "POST /repos/acme/app/pulls",
        "POST /repos/acme/app/issues",
        "GET /repos/acme/app/issues/**",
        "GET /repositories/1001/pulls/**",
      ]) {
        assert.ok(operations.includes(expected), expected);
      }
      const input = {
        namespaceId: namespace.id,
        source: makeSource(actionsPerms),
        bindings: [actionsBinding],
        grants,
        ceiling,
      };
      const admitted = admitGitHubRepositoryCredentials(actionsReg, {
        ...input,
        sandbox: box(),
      });
      assert.ok(admitted);
      assert.ok(
        admitted.credentialRequests.every(
          (request) => request.binary === ANY_EXECUTABLE && !Object.hasOwn(request, "subject"),
        ),
      );
      assert.deepEqual(
        admitted.credentialRequests.map(({ requestPolicy }) => requestPolicy),
        withActions.credentialRequests.map(({ requestPolicy }) => requestPolicy),
      );
      assert.deepEqual(
        admitted.publicRepositoryMetadataRequests,
        os.publicRepositoryMetadataRequests,
      );
      assert.equal(admitted.deploymentNetworkGrants?.length, 2);
      assert.ok(
        admitted.deploymentNetworkGrants?.every(
          (grant) => grant.binary === ANY_EXECUTABLE && grant.requestPolicy.method === "GET",
        ),
      );
      const optOut = admitGitHubRepositoryCredentials(actionsReg, {
        ...input,
        sandbox: box(false),
      });
      assert.ok(optOut);
      assert.equal(optOut.deploymentNetworkGrants, undefined);
      assert.deepEqual(
        optOut.credentialRequests.filter(({ host }) => host === "api.github.com"),
        authenticatedMetadata("acme/app"),
      );
      assert.deepEqual(
        optOut.publicRepositoryMetadataRequests,
        admitted.publicRepositoryMetadataRequests,
      );
      assert.deepEqual(
        admitGitHubRepositoryCredentials(actionsReg, {
          ...input,
          sandbox: box(false),
          enforceAdmissionOptOut: false,
        }),
        admitted,
      );
      assert.equal(
        admitGitHubRepositoryCredentials(actionsReg, input),
        undefined,
        "a missing Sandbox cannot qualify managed GitHub routes",
      );
      for (const [selected, count] of [
        [[{ ...app, ...deny }, peer], 0],
        [[app, peer], 2],
      ] as const) {
        const current = admitGitHubRepositoryCredentials(paired, {
          ...pairedInput,
          sandbox: box(),
          grants: selected,
        });
        assert.ok(current);
        assert.equal(current.deploymentNetworkGrants?.length ?? 0, count);
        assert.equal(
          current.credentialRequests.filter(({ host }) => host === "api.github.com").length,
          count === 0 ? 0 : 30,
        );
      }
    },
  );

  // Explicit opt-out on OpenShell SandboxDriver omits Actions download egress for fresh admission.
  const optedOut = admitGitHubRepositoryCredentials(actionsReg, {
    namespaceId: namespace.id,
    source: makeSource(actionsPerms),
    bindings: [actionsBinding],
    grants,
    ceiling,
    sandbox: optOutSandbox,
  });
  assert.ok(optedOut);
  assert.equal(optedOut.deploymentNetworkGrants, undefined);
  assert.deepEqual(
    optedOut.credentialRequests.filter(({ host }) => host === "api.github.com"),
    authenticatedMetadata("acme/app"),
  );

  // Saved-revision recovery (enforceAdmissionOptOut: false) preserves frozen download hosts while
  // Source + Namespace actions:read remain granted, and still revokes them if actions:read is removed.
  const recoveredUnderOptOut = admitGitHubRepositoryCredentials(actionsReg, {
    namespaceId: namespace.id,
    source: makeSource(actionsPerms),
    bindings: [actionsBinding],
    grants,
    ceiling,
    sandbox: optOutSandbox,
    enforceAdmissionOptOut: false,
  });
  assert.ok(recoveredUnderOptOut);
  assert.equal(recoveredUnderOptOut.deploymentNetworkGrants?.length, 2);
  assert.deepEqual(recoveredUnderOptOut.credentialRequests, withActions.credentialRequests);
  const revokedActionsRecovery = admitGitHubRepositoryCredentials(noActionsReg, {
    namespaceId: namespace.id,
    source: makeSource(noActionsPerms),
    bindings: [noActionsBinding],
    grants,
    ceiling,
    sandbox: optOutSandbox,
    enforceAdmissionOptOut: false,
  });
  assert.ok(revokedActionsRecovery);
  assert.equal(revokedActionsRecovery.deploymentNetworkGrants, undefined);
  assert.deepEqual(
    revokedActionsRecovery.credentialRequests.filter(({ host }) => host === "api.github.com"),
    authenticatedMetadata("acme/app"),
  );

  // OpenShell compiles all 2 hosts into ONE grouped oce-staged-http-* rule (GET-only + HEAD deny, omitted tls, no credential_binding).
  const repoBinding = {
    bindingRef: "repository",
    sourceRef: { kind: "credential_source" as const, id: "cs_repo", namespaceId: namespace.id },
    consumer: { kind: "repository" as const },
    projection: { environment: "GITHUB_TOKEN" },
  };
  const deployment = {
    ...f.context.revision.credentialDeployment!,
    networkAccessPolicy: {
      allowed: [
        request,
        ...withActions.credentialRequests.map(injectionRequestMatch),
        ...sandboxDeploymentNetworkRequests(withActions.deploymentNetworkGrants!),
      ],
    },
    bindings: [
      { ...binding, injectionPolicy: injection },
      { ...repoBinding, injectionPolicy: { allowedRequests: withActions.credentialRequests } },
    ],
  };
  const baselineDefaults = defaultSandbox.admitNetworkPolicy([], 1).defaults;
  const snapshot = {
    driverId: "sandbox",
    implementation: "openshell",
    version: 1,
    defaults: baselineDefaults,
    additions: [],
    deploymentGrants: withActions.deploymentNetworkGrants!,
    repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, ceiling)!,
  };
  const repoRevision = {
    ...f.context.revision,
    sandboxPolicy: snapshot,
    credentialSources: [
      { sourceId: binding.sourceRef.id, sourceType: "static", tokenServiceInstanceId: "tokens" },
      {
        sourceId: "cs_repo",
        sourceType: "github-app-installation",
        tokenServiceInstanceId: "tokens",
      },
    ],
    repositoryCredentials: {
      authorization: "credential_source" as const,
      driver: { id: "repo", implementation: "github" },
      bindings: [actionsBinding],
    },
    credentialDeployment: deployment,
  };
  const baseline = { version: 1, network_policies: baselineDefaults };
  assert.equal(
    stagedRepositoryAccessApproved(repoRevision, "repository", recoveredUnderOptOut),
    true,
  );
  assert.equal(
    stagedRepositoryAccessApproved(repoRevision, "repository", revokedActionsRecovery),
    false,
  );
  const compiled = compileOpenShellCredentialPolicy(deployment, snapshot.defaults, false);
  assert.equal(compiled.publicRoutes.length, 2);

  const deployedPolicies = openShellRepositoryDeploymentPolicy(
    repoRevision,
    baseline,
    compiled.credentialRoutes,
  );
  assert.equal(deployedPolicies.repositoryPublicRuleNames.size, 1);
  const [groupRuleName] = [...deployedPolicies.repositoryPublicRuleNames];
  assert.ok(groupRuleName?.startsWith("oce-staged-http-"));

  // Public metadata follows the repository grant. Downloads need the active binding.
  const idleNetworks = record(deployedPolicies.idle.network_policies);
  assert.equal(Object.hasOwn(idleNetworks, groupRuleName!), false);
  const metadata = Object.values(idleNetworks)
    .map(record)
    .find((rule) =>
      (rule.endpoints as Wire[]).some((endpoint) => endpoint.host === "api.github.com"),
    );
  assert.ok(metadata);
  assert.deepEqual(metadata.binaries, [{ path: ANY_EXECUTABLE }]);

  // Download hosts share a single rule in the combined policy.
  const combinedNetworks = record(deployedPolicies.combined.network_policies);
  const groupRule = record(combinedNetworks[groupRuleName!]);
  assert.deepEqual(groupRule.binaries, [{ path: "/usr/local/bin/gh" }]);
  const endpoints = groupRule.endpoints as Wire[];
  assert.equal(endpoints.length, 2);
  for (const endpoint of endpoints) {
    assert.deepEqual(endpoint.ports, [443]);
    assert.equal(endpoint.path, "/**");
    assert.equal(endpoint.protocol, "rest");
    assert.equal(endpoint.enforcement, "NETWORK_ENFORCEMENT_MODE_ENFORCE");
    assert.equal("tls" in endpoint, false);
    assert.equal("credential_binding" in endpoint, false);
    assert.deepEqual(endpoint.rules, [{ allow: { method: "GET", path: "/**" } }]);
    assert.deepEqual(endpoint.deny_rules, [{ method: "HEAD", path: "/**" }]);
  }

  // Withdrawing "repository" excludes the grouped Actions download rule from admitted policies.
  const afterRepoWithdrawal = stagedCredentialPolicies(
    baseline,
    repoRevision,
    snapshot,
    new Set(["model"]),
    false,
  );
  const withdrawnNetworks = record(afterRepoWithdrawal.admitted.network_policies);
  assert.equal(Object.hasOwn(withdrawnNetworks, groupRuleName!), false);

  // Live proxy withdrawal of "repository" removes both repo credential routes AND the grouped Actions download rule!
  async function configureActions(target: typeof f) {
    target.sourceVersions.set(repoBinding.sourceRef.id, "gh-v1");
    const context = { ...target.context, revision: repoRevision };
    target.sandbox.spec.policy = structuredClone(deployedPolicies.idle) as Wire;
    target.sandbox.metadata.annotations["openclaw.dev/managed-policy-baseline-v1"] =
      openShellPolicyBaselineDigest(deployedPolicies.idle);
    target.state.policyStatus = {
      active_version: 1,
      revision: {
        version: 1,
        status: "POLICY_STATUS_LOADED",
        policy: structuredClone(deployedPolicies.idle),
        policy_hash: "a".repeat(64),
      },
    };
    await target.proxy.configureDeployment(context, {
      ...configuration,
      bindings: [
        target.suppliedBinding,
        {
          bindingRef: repoBinding.bindingRef,
          resolveCredential: async () => ({ credential: "synthetic-gh-token", version: "gh-v1" }),
        },
      ],
    });
    const stored = record(target.state.policyStatus!.revision);
    const policy = record(stored.policy);
    const networks = record(policy.network_policies);
    assert.ok(Object.hasOwn(networks, groupRuleName!));
    const setEffective = () => {
      const effective = structuredClone(policy);
      for (const rule of Object.values(record(effective.network_policies))) {
        for (const endpoint of record(rule).endpoints as Wire[]) {
          if (endpoint.credential_binding) {
            endpoint.provider_credentialed = true;
          }
        }
      }
      target.state.config = {
        workspace: target.sandbox.metadata.workspace,
        version: stored.version,
        configuration_admitted: true,
        policy: effective,
      };
    };
    return { context, networks, setEffective };
  }
  const { context: repoContext, setEffective } = await configureActions(f);
  setEffective();
  for (const scenario of [
    "stopped",
    "renamed",
    "duplicate",
    "wildcard",
    "missing-retained",
    "intact-retained",
  ] as const) {
    await t.test(scenario, async (child) => {
      const live = scenario === "missing-retained" || scenario === "intact-retained";
      const other = await fixture(child, namespace.name, namespace.id, "provider");
      const { context, networks, setEffective: updateEffective } = await configureActions(other);
      if (scenario === "renamed" || scenario === "duplicate") {
        networks.copy = { ...record(networks[groupRuleName!]), name: "copy" };
      }
      if (scenario === "renamed" || scenario === "missing-retained") {
        delete networks[groupRuleName!];
      }
      if (scenario === "wildcard") {
        networks.extra = {
          name: "extra",
          endpoints: [{ host: "*.blob.core.windows.net", ports: [443] }],
        };
      }
      if (live) {
        updateEffective();
      } else {
        other.sandbox.status.phase = "SANDBOX_PHASE_STOPPED";
        other.sandbox.spec.policy = structuredClone(deployedPolicies.idle) as Wire;
      }
      const writes = other.state.policyUpdates.length;
      const detaches = other.state.detaches.length;
      const remove = () =>
        other.proxy.removeDeployment(context, {
          targetRef: configuration.targetRef,
          ...(live ? { bindingRefs: ["model"] } : {}),
        });
      if (scenario === "stopped" || scenario === "intact-retained") {
        await remove();
        const remaining = record(
          record(record(other.state.policyStatus!.revision).policy).network_policies,
        );
        assert.equal(Object.hasOwn(remaining, groupRuleName!), live);
        assert.deepEqual(remaining[PUBLIC_GIT_READ_RULE_NAME], publicGitReadRule());
        assert.equal(other.state.policyUpdates.length, writes + 1);
        await remove();
        assert.equal(other.state.policyUpdates.length, writes + 1);
      } else {
        await assert.rejects(
          remove(),
          (error: unknown) =>
            error instanceof CredentialWithdrawalRefusedError &&
            error.code === "CREDENTIAL_WITHDRAWAL_MISCONFIGURED",
        );
        assert.equal(other.state.policyUpdates.length, writes);
        assert.equal(other.state.detaches.length, detaches);
      }
    });
  }

  await f.proxy.removeDeployment(repoContext, {
    targetRef: configuration.targetRef,
    bindingRefs: ["repository"],
  });
  const loadedAfterWithdraw = record(
    record(record(f.state.policyStatus!.revision).policy).network_policies,
  );
  assert.equal(Object.hasOwn(loadedAfterWithdraw, groupRuleName!), false);
  assert.deepEqual(loadedAfterWithdraw[PUBLIC_GIT_READ_RULE_NAME], publicGitReadRule());
  assert.deepEqual(loadedAfterWithdraw[String(metadata.name)], metadata);
  assert.equal(
    Object.values(loadedAfterWithdraw).some((rule) =>
      (record(rule).endpoints as Wire[]).some(
        (endpoint) => endpoint.host === "api.github.com" && endpoint.credential_binding,
      ),
    ),
    false,
    "repository withdrawal removes Actions API credential injection as well as storage access",
  );
  // Idempotent retry of repository withdrawal succeeds cleanly.
  await f.proxy.removeDeployment(repoContext, {
    targetRef: configuration.targetRef,
    bindingRefs: ["repository"],
  });

  // Overlapping wildcard L4 Agent addition targeting *.blob.core.windows.net fails admission closed.
  assert.throws(
    () =>
      compileOpenShellCredentialPolicy(
        {
          ...deployment,
          networkAccessPolicy: {
            allowed: [
              ...deployment.networkAccessPolicy.allowed,
              {
                binary: "/usr/local/bin/gh",
                host: "*.blob.core.windows.net",
                ports: [{ from: 443, to: 443 }],
              },
            ],
          },
        },
        snapshot.defaults,
        false,
      ),
    OpenShellSandboxConfigurationFailure,
  );
});

test("GitHub commit checks and statuses read ACLs admit GET-only routes on OpenShell and Strands Box", async (t) => {
  const namespace = { id: "ns-checks-reads", name: "Checks Reads" };
  const f = await fixture(t, namespace.name, namespace.id, "provider");
  const modelSourceId = "src-model-checks";
  const repoSourceId = "src-repo-checks";
  const openShellOptOutSandbox = new ManagedOpenShellSandbox(
    {
      gateway: {},
      kubernetes: {
        serviceAccount: { mode: "gatewayConfigured" },
        sandboxDataMount: {
          subPath: "workspace",
          mountPath: "/sandbox/oce/workspace",
          readOnly: false,
        },
        userNamespaces: false,
      },
      policy: {
        process: { runAsUser: "1000", runAsGroup: "1000" },
        networkPolicies: [
          {
            name: "baseline",
            binaries: [{ path: "/usr/bin/env" }],
            endpoints: [
              { host: "baseline.example.test", ports: [443], protocol: "tcp", tls: "skip" },
            ],
          },
        ],
        deploymentNetworkGrants: false,
      },
    },
    { id: "sandbox", backend: f.backend },
  );
  const boxOptOutSandbox = new StrandsBoxSandboxDriver(
    {
      ...boxSelection(kubernetesNamespaceName(namespace.id), "amd64"),
      policy: {
        deploymentNetworkGrants: false,
        networkPolicies: [],
      },
    },
    { ...managedBoxSelection, id: "strands-box-sandbox-checks" },
  );

  const makeRegistry = (
    permissions: Record<string, string>,
    apiLimits?: { readonly default: "none" },
  ) =>
    validateGitHubRepositoryRegistry({
      version: 1,
      backendId: "github-backend",
      providerInstanceId: "github-provider",
      appId: "12345",
      githubInstallationId: "67890",
      maximumDurationSeconds: 600,
      repositories: [
        {
          repositoryRef: "app",
          repositoryId: "1001",
          repository: "acme/app",
          namespaces: [
            {
              namespaceId: namespace.id,
              profiles: ["github-repository"],
              nativeGit: "v1",
              permissions,
              ...(apiLimits ? { apiLimits } : {}),
            },
          ],
        },
      ],
    });
  const makeSource = (permissions: Record<string, string>) => ({
    id: repoSourceId,
    namespaceId: namespace.id,
    name: "GitHub App Checks",
    type: "github-app-installation" as const,
    credentialClientId: "ccr-checks",
    tokenServiceInstanceId: "ts-instance-1",
    state: "ready" as const,
    scope: {
      appId: "12345",
      installationId: "67890",
      repositories: [{ repositoryId: "1001", repository: "acme/app" }],
      permissions,
    },
    createdAt: "2026-12-10T00:00:00.000Z",
  });

  const cases = [
    {
      name: "checks:read with read grant",
      access: "read" as const,
      registryPerms: { metadata: "read", contents: "read", checks: "read" },
      expectedTokenPerms: { metadata: "read", contents: "read", checks: "read" },
      expectedPaths: [
        "/repos/acme/app/commits/**",
        "/repos/acme/app/check-runs/**",
        "/repos/acme/app/check-suites/**",
        "/repositories/1001/commits/**",
        "/repositories/1001/check-runs/**",
        "/repositories/1001/check-suites/**",
      ],
    },
    {
      name: "statuses:read with read grant",
      access: "read" as const,
      registryPerms: { metadata: "read", contents: "read", statuses: "read" },
      expectedTokenPerms: { metadata: "read", contents: "read", statuses: "read" },
      expectedPaths: ["/repos/acme/app/commits/**", "/repositories/1001/commits/**"],
    },
    {
      name: "both checks:write and statuses:write with write grant deduplicate /commits/**",
      access: "write" as const,
      registryPerms: { metadata: "read", contents: "write", checks: "write", statuses: "write" },
      expectedTokenPerms: {
        metadata: "read",
        contents: "write",
        checks: "read",
        statuses: "read",
      },
      expectedPaths: [
        "/repos/acme/app/commits/**",
        "/repos/acme/app/check-runs/**",
        "/repos/acme/app/check-suites/**",
        "/repositories/1001/commits/**",
        "/repositories/1001/check-runs/**",
        "/repositories/1001/check-suites/**",
      ],
    },
    {
      name: "neither checks nor statuses granted",
      access: "read" as const,
      registryPerms: { metadata: "read", contents: "read" },
      expectedTokenPerms: { metadata: "read", contents: "read" },
      expectedPaths: [],
    },
    {
      name: "namespace apiLimits.default=none suppresses checks and statuses",
      access: "read" as const,
      registryPerms: { metadata: "read", contents: "read", checks: "read", statuses: "read" },
      namespaceApiLimits: { default: "none" as const },
      expectedTokenPerms: { metadata: "read", contents: "read" },
      expectedPaths: [],
    },
  ];

  for (const scenario of cases) {
    const reg = makeRegistry(scenario.registryPerms, scenario.namespaceApiLimits);
    const binding = resolveGitHubRepositoryBinding(reg, {
      namespaceId: namespace.id,
      repositoryRef: "app",
      profile: "github-repository",
    });
    const ceiling = [{ repository: "acme/app", access: scenario.access }];
    const prepared = prepareGitHubRepositorySource(reg, {
      namespaceId: namespace.id,
      access: {
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: "app", access: scenario.access }],
      },
      bindings: [binding],
      ceiling,
    });
    assert.ok(prepared && "scope" in prepared, scenario.name);
    assert.deepEqual(prepared.scope.permissions, scenario.expectedTokenPerms, scenario.name);

    const source = makeSource(prepared.scope.permissions);
    const grants = [{ repository: "acme/app", access: scenario.access }];
    const osAdmitted = admitGitHubRepositoryCredentials(reg, {
      namespaceId: namespace.id,
      source,
      bindings: [binding],
      grants,
      ceiling,
      sandbox: openShellOptOutSandbox,
    });
    const boxAdmitted = admitGitHubRepositoryCredentials(reg, {
      namespaceId: namespace.id,
      source,
      bindings: [binding],
      grants,
      ceiling,
      sandbox: boxOptOutSandbox,
    });
    assert.ok(osAdmitted && boxAdmitted, scenario.name);
    assert.equal(osAdmitted.deploymentNetworkGrants, undefined);
    assert.equal(boxAdmitted.deploymentNetworkGrants, undefined);

    const osApi = osAdmitted.credentialRequests.filter(({ host }) => host === "api.github.com");
    const boxApi = boxAdmitted.credentialRequests.filter(({ host }) => host === "api.github.com");
    assert.deepEqual(
      osApi.map(({ binary, requestPolicy }) => [
        binary,
        requestPolicy?.type === "http" ? requestPolicy.method : "",
        requestPolicy?.path,
      ]),
      [
        ...(scenario.namespaceApiLimits?.default === "none" ? [] : metadataPaths("acme/app")),
        ...scenario.expectedPaths,
      ].map((path) => [ANY_EXECUTABLE, "GET", path]),
      scenario.name,
    );
    assert.deepEqual(boxApi, osApi, scenario.name);

    if (scenario.expectedPaths.length > 0) {
      // Grant-level apiLimits.default="none" also suppresses checks/statuses routes.
      const suppressed = admitGitHubRepositoryCredentials(reg, {
        namespaceId: namespace.id,
        source,
        bindings: [binding],
        grants: [
          { repository: "acme/app", access: scenario.access, apiLimits: { default: "none" } },
        ],
        ceiling,
        sandbox: openShellOptOutSandbox,
      });
      assert.ok(suppressed);
      assert.deepEqual(
        suppressed.credentialRequests.filter(({ host }) => host === "api.github.com"),
        [],
      );
    }
  }

  // OpenShell proxy policy compiles checks/statuses routes for /** with HEAD denied,
  // and refuses POST/PATCH/DELETE.
  const checksPerms = { metadata: "read", contents: "read", checks: "read", statuses: "read" };
  const checksReg = makeRegistry(checksPerms);
  const checksBinding = resolveGitHubRepositoryBinding(checksReg, {
    namespaceId: namespace.id,
    repositoryRef: "app",
    profile: "github-repository",
  });
  const checksGrants = [{ repository: "acme/app", access: "read" as const }];
  const admitted = admitGitHubRepositoryCredentials(checksReg, {
    namespaceId: namespace.id,
    source: makeSource(checksPerms),
    bindings: [checksBinding],
    grants: checksGrants,
    ceiling: checksGrants,
    sandbox: openShellOptOutSandbox,
  });
  assert.ok(admitted);
  const snapshot = openShellOptOutSandbox.admitNetworkPolicy([], 1);
  type RevisionDeployment = NonNullable<AgentRevision["credentialDeployment"]>;
  const deployment: RevisionDeployment = {
    driver: {
      id: openShellOptOutSandbox.id,
      implementation: "openshell",
      configurationId: "a".repeat(64),
    },
    proxyDriverId: "openshell-proxy",
    networkAccessPolicy: {
      allowed: [
        {
          binary: "/usr/bin/node",
          host: "api.openai.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
        },
        ...admitted.credentialRequests.map(injectionRequestMatch),
      ],
    },
    bindings: [
      {
        bindingRef: "model",
        sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: modelSourceId },
        consumer: { kind: "model", providerId: "openai" },
        projection: { environment: "OPENAI_API_KEY" },
        injectionPolicy: {
          allowedRequests: [
            {
              binary: "/usr/bin/node",
              host: "api.openai.com",
              ports: [{ from: 443, to: 443 }],
              requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
              presentation: { header: "authorization" },
            },
          ],
        },
      },
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: repoSourceId },
        consumer: { kind: "repository" },
        projection: { environment: "GITHUB_TOKEN" },
        injectionPolicy: { allowedRequests: [...admitted.credentialRequests] },
      },
    ],
  };
  const revision: AgentRevision = {
    ...f.context.revision,
    id: "rev-checks-os",
    agentId: "agent-checks-os",
    namespaceId: namespace.id,
    sandboxDriverId: openShellOptOutSandbox.id,
    sandboxPolicy: {
      ...snapshot,
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(checksGrants, checksGrants)!,
    },
    credentialDeployment: deployment,
    repositoryCredentials: {
      authorization: "credential_source",
      driver: { id: "repo", implementation: "github" },
      bindings: [checksBinding],
    },
  };
  const compiled = compileOpenShellCredentialPolicy(deployment, snapshot.defaults, false);
  const narrowed = narrowOpenShellRepositoryRoutes(revision, compiled.credentialRoutes);
  const deployed = openShellRepositoryDeploymentPolicy(
    revision,
    { network_policies: structuredClone(snapshot.defaults) },
    narrowed,
    false,
  );
  const combinedNetworks = record(deployed.combined.network_policies);
  const checkRules = Object.values(combinedNetworks)
    .map((rule) => record(rule))
    .filter((rule) =>
      (rule.endpoints as Wire[]).some(
        (ep) =>
          ep.host === "api.github.com" &&
          typeof ep.path === "string" &&
          /^\/(repos\/acme\/app|repositories\/1001)\/(commits|check-runs|check-suites)\/\*\*$/u.test(
            ep.path,
          ),
      ),
    );
  // GitHub's pagination links use the numeric repository ID, so both forms render.
  assert.equal(checkRules.length, 6);
  for (const rule of checkRules) {
    assert.deepEqual(rule.binaries, [{ path: ANY_EXECUTABLE }]);
    const ep = record((rule.endpoints as Wire[])[0]);
    const path = String(ep.path);
    const base = path.slice(0, -3);
    assert.deepEqual(ep.rules, [
      { allow: { method: "GET", path: base } },
      { allow: { method: "GET", path } },
    ]);
    assert.deepEqual(ep.deny_rules, [
      { method: "HEAD", path: base },
      { method: "HEAD", path },
    ]);
  }

  // Writes on either form, and reads by another repository's numeric ID, are refused.
  const resources = ["commits", "check-runs", "check-suites"] as const;
  const badRequests = [
    ...["/repos/acme/app", "/repositories/1001"].flatMap((prefix) =>
      (["POST", "PATCH", "DELETE"] as const).flatMap((method) =>
        resources.map((resource) => ({ method, path: `${prefix}/${resource}/**` })),
      ),
    ),
    ...resources.map((resource) => ({
      method: "GET" as const,
      path: `/repositories/2002/${resource}/**`,
    })),
  ];
  for (const { method, path } of badRequests) {
    const badReq = {
      binary: ANY_EXECUTABLE,
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http" as const, method, path },
      presentation: { header: "authorization" as const },
    };
    const badDeployment: RevisionDeployment = {
      ...deployment,
      networkAccessPolicy: {
        allowed: [...deployment.networkAccessPolicy.allowed, injectionRequestMatch(badReq)],
      },
      bindings: deployment.bindings.map((entry) =>
        entry.bindingRef === "repository"
          ? {
              ...entry,
              injectionPolicy: {
                allowedRequests: [...entry.injectionPolicy.allowedRequests, badReq],
              },
            }
          : entry,
      ),
    };
    const badCompiled = compileOpenShellCredentialPolicy(badDeployment, snapshot.defaults, false);
    assert.throws(
      () =>
        narrowOpenShellRepositoryRoutes(
          { ...revision, credentialDeployment: badDeployment },
          badCompiled.credentialRoutes,
        ),
      /admitted repository credential policy is unsupported/,
    );
  }
});

test("OpenShell renders Write as issue and pull request write subtrees beside the creation routes", async (t) => {
  const f = await fixture(t);
  const openShellSandbox = openShellAdmissionSandbox();
  const strandsSandbox = new StrandsBoxSandboxDriver(
    {
      ...boxSelection(kubernetesNamespaceName(namespace.id), "amd64"),
      policy: {
        networkPolicies: [],
      },
    },
    { ...managedBoxSelection, id: "strands-repository-writes" },
  );
  const permissions = {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
  };
  const repositories = [
    { repositoryRef: "1001", repositoryId: "1001", repository: "acme/app" },
    { repositoryRef: "1002", repositoryId: "1002", repository: "acme/docs" },
  ];
  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: "github-backend",
      providerInstanceId: "github-client",
      appId: "99001",
      githubInstallationId: "77001",
      maximumDurationSeconds: 600,
      repositories: repositories.map((entry) => ({
        ...entry,
        namespaces: [
          {
            namespaceId: namespace.id,
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions,
          },
        ],
      })),
    },
    undefined,
    { live: true, repositoryReads: true },
  );
  const issuesOnly = { ...permissions, pull_requests: "read" };
  const pullsOnly = { metadata: "read", contents: "write", pull_requests: "write" };
  const configured = validateGitHubRepositoryRegistry({
    version: 1,
    backendId: "github-backend",
    providerInstanceId: "github-client",
    appId: "99001",
    githubInstallationId: "77001",
    maximumDurationSeconds: 600,
    repositories: repositories.map((entry) => ({
      ...entry,
      namespaces: [
        {
          namespaceId: namespace.id,
          profiles: ["github-repository"],
          nativeGit: "v1",
          permissions: pullsOnly,
        },
      ],
    })),
  });
  type Grant = { readonly repository: string; readonly access: "read" | "write" };
  const uniform: Grant[] = [{ repository: "acme/app", access: "write" }];
  const mixed: Grant[] = [...uniform, { repository: "acme/docs", access: "read" }];
  const bindingsFor = (grants: readonly Grant[], from = registry) =>
    repositories
      .filter(({ repository }) => grants.some((grant) => grant.repository === repository))
      .map(({ repositoryRef }) =>
        resolveGitHubRepositoryBinding(from, {
          namespaceId: namespace.id,
          repositoryRef,
          profile: "github-repository",
        }),
      );
  const admit = (
    grants: readonly Grant[],
    sandbox: ReturnType<typeof openShellAdmissionSandbox> | StrandsBoxSandboxDriver,
    sourcePermissions: Record<string, string> = permissions,
    from = registry,
  ) => {
    const admitted = admitGitHubRepositoryCredentials(from, {
      namespaceId: namespace.id,
      source: {
        id: "src-repository-writes",
        namespaceId: namespace.id,
        name: "GitHub Repository Writes",
        type: "github-app-installation" as const,
        state: "ready" as const,
        credentialClientId: "github-client",
        tokenServiceInstanceId: "ts-1",
        scope: {
          appId: "99001",
          installationId: "77001",
          repositories: repositories
            .filter(({ repository }) => grants.some((grant) => grant.repository === repository))
            .map(({ repositoryId, repository }) => ({ repositoryId, repository })),
          permissions: sourcePermissions,
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      bindings: bindingsFor(grants, from),
      grants,
      // The Installation allows Write on both; the mixed Agent selects Read on one.
      ceiling: grants.map(({ repository }) => ({ repository, access: "write" as const })),
      sandbox,
    });
    assert.ok(admitted);
    return admitted;
  };
  const apiRoutes = (admitted: ReturnType<typeof admit>) =>
    admitted.credentialRequests
      .filter(({ host }) => host === "api.github.com")
      .map(
        ({ binary, requestPolicy }) =>
          `${binary} ${requestPolicy?.type === "http" ? requestPolicy.method : ""} ${requestPolicy?.path}`,
      );
  const routes = (caller: string, method: string, paths: readonly string[]) =>
    paths.map((path) => `${caller} ${method} ${path}`);
  const writes = (caller: string, family: string) =>
    ["POST", "PATCH", "PUT", "DELETE"].map(
      (method) => `${caller} ${method} /repos/acme/app/${family}/**`,
    );
  const reads = (caller: string, ids: readonly string[], slugs: readonly string[]) => [
    ...routes(
      caller,
      "GET",
      slugs.flatMap((slug) => [`/repos/${slug}/issues/**`, `/repos/${slug}/pulls/**`]),
    ),
    ...routes(
      caller,
      "GET",
      ids.flatMap((id) => [`/repositories/${id}/issues/**`, `/repositories/${id}/pulls/**`]),
    ),
  ];
  for (const sandbox of [openShellSandbox, strandsSandbox]) {
    const caller = ANY_EXECUTABLE;
    assert.deepEqual(apiRoutes(admit(uniform, sandbox)), [
      ...routes(caller, "GET", metadataPaths("acme/app")),
      `${caller} POST /repos/acme/app/pulls`,
      ...writes(caller, "pulls"),
      `${caller} POST /repos/acme/app/issues`,
      ...writes(caller, "issues"),
      ...reads(caller, ["1001"], ["acme/app"]),
    ]);
    // A Read repository on the token withholds both subtrees; pull request creation stays.
    assert.deepEqual(apiRoutes(admit(mixed, sandbox)), [
      ...routes(caller, "GET", metadataPaths("acme/app", "acme/docs")),
      `${caller} POST /repos/acme/app/pulls`,
      ...reads(caller, ["1001", "1002"], ["acme/app", "acme/docs"]),
    ]);
    // Issue routes also change pull requests: without pull request creation, issue creation only.
    assert.deepEqual(apiRoutes(admit(uniform, sandbox, issuesOnly)), [
      ...routes(caller, "GET", metadataPaths("acme/app")),
      `${caller} POST /repos/acme/app/issues`,
      ...reads(caller, ["1001"], ["acme/app"]),
    ]);
    // Metadata alone does not grant a write subtree beside pull request creation.
    assert.deepEqual(apiRoutes(admit(uniform, sandbox, pullsOnly, configured)), [
      ...routes(caller, "GET", metadataPaths("acme/app")),
      `${caller} POST /repos/acme/app/pulls`,
    ]);
  }

  type RevisionDeployment = NonNullable<AgentRevision["credentialDeployment"]>;
  const snapshot = openShellSandbox.admitNetworkPolicy([], 1);
  const modelRequest = {
    binary: ANY_EXECUTABLE,
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/v1/responses" },
  };
  const render = (grants: readonly Grant[], repositoryRequests: CredentialInjectionRule[]) => {
    const deployment: RevisionDeployment = {
      driver: {
        id: openShellSandbox.id,
        implementation: "openshell",
        configurationId: "a".repeat(64),
      },
      proxyDriverId: openShellSandbox.id,
      networkAccessPolicy: {
        allowed: [modelRequest, ...repositoryRequests.map(injectionRequestMatch)],
      },
      bindings: [
        {
          bindingRef: "model",
          sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: "src-model" },
          consumer: { kind: "model", providerId: "openai" },
          projection: { environment: "OPENAI_API_KEY" },
          injectionPolicy: {
            allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
          },
        },
        {
          bindingRef: "repository",
          sourceRef: {
            kind: "credential_source",
            namespaceId: namespace.id,
            id: "src-repository-writes",
          },
          consumer: { kind: "repository" },
          projection: { environment: "GITHUB_TOKEN" },
          injectionPolicy: { allowedRequests: repositoryRequests },
        },
      ],
    };
    const revision: AgentRevision = {
      ...f.context.revision,
      id: "rev-repository-writes",
      agentId: "agent-repository-writes",
      namespaceId: namespace.id,
      sandboxDriverId: openShellSandbox.id,
      sandboxPolicy: {
        ...snapshot,
        repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants)!,
      },
      credentialDeployment: deployment,
      repositoryCredentials: {
        authorization: "credential_source",
        driver: { id: "repo", implementation: "github" },
        bindings: bindingsFor(grants),
      },
    };
    const compiled = compileOpenShellCredentialPolicy(deployment, snapshot.defaults, false);
    const narrowed = narrowOpenShellRepositoryRoutes(revision, compiled.credentialRoutes);
    const deployed = openShellRepositoryDeploymentPolicy(
      revision,
      { network_policies: structuredClone(snapshot.defaults) },
      narrowed,
      false,
    );
    const endpoints = Object.values(record(deployed.combined.network_policies)).flatMap((raw) =>
      ((record(raw).endpoints as Wire[] | undefined) ?? []).filter(
        (endpoint) => endpoint.host === "api.github.com",
      ),
    );
    return { narrowed, endpoints };
  };
  type Rule = { readonly method: string; readonly path: string };
  // `**` crosses segments and `*` stays inside one.
  const glob = (pattern: string) =>
    new RegExp(
      `^${pattern
        .split("**")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, "[^/]*"))
        .join(".*")}$`,
      "u",
    );
  // OpenShell picks the most specific endpoint path, then its rules; a GET rule also matches HEAD.
  const admits = (endpoints: readonly Wire[], method: string, path: string) => {
    const [endpoint] = endpoints
      .filter((candidate) => pathCovered(path, String(candidate.path)))
      .sort(
        (a, b) =>
          Number(b.path === path) - Number(a.path === path) ||
          String(b.path).length - String(a.path).length,
      );
    const rules = ((endpoint?.rules as { allow: Rule }[] | undefined) ?? []).map(
      ({ allow }) => allow,
    );
    const denied = (endpoint?.deny_rules as Rule[] | undefined) ?? [];
    return (
      rules.some(
        (rule) =>
          (rule.method === method || (method === "HEAD" && rule.method === "GET")) &&
          glob(rule.path).test(path),
      ) && !denied.some((rule) => rule.method === method && glob(rule.path).test(path))
    );
  };
  const expectCases = (
    endpoints: readonly Wire[],
    admitted: readonly GitHubWriteCase[],
    refused: readonly GitHubWriteCase[],
  ) => {
    for (const [method, path] of admitted) {
      assert.equal(admits(endpoints, method, path), true, `admit ${method} ${path}`);
    }
    for (const [method, path] of refused) {
      assert.equal(admits(endpoints, method, path), false, `refuse ${method} ${path}`);
    }
  };

  // The exact creation route and its write subtree both yield the creation rule; it renders once.
  const uniformRequests = [...admit(uniform, openShellSandbox).credentialRequests];
  const metadataOnly = uniformRequests.filter(
    ({ host, requestPolicy }) =>
      host === "github.com" || metadataPaths("acme/app").includes(requestPolicy?.path ?? ""),
  );
  expectCases(render(uniform, metadataOnly).endpoints, metadataAllowed, metadataDenied);
  // A revision with only the original authenticated GET must not acquire new reads.
  expectCases(
    render(
      uniform,
      metadataOnly.filter(
        (r) => r.host === "github.com" || r.requestPolicy?.path === "/repos/acme/app",
      ),
    ).endpoints,
    metadataAllowed.slice(0, 1),
    metadataAllowed.slice(1),
  );
  const uniformRendered = render(uniform, uniformRequests);
  expectCases(uniformRendered.endpoints, UNIFORM_WRITE_ADMITTED, UNIFORM_WRITE_REFUSED);
  const pullsExact = uniformRendered.narrowed.find(
    (route) => route.host === "api.github.com" && route.path === "/repos/acme/app/pulls",
  );
  assert.ok(pullsExact?.protocol === "rest");
  assert.deepEqual(
    pullsExact.rules.map(({ allow }) => `${allow.method} ${allow.path}`),
    [
      "POST /repos/acme/app/pulls",
      "POST /repos/acme/app/pulls/**",
      "PATCH /repos/acme/app/pulls",
      "PATCH /repos/acme/app/pulls/**",
      "PUT /repos/acme/app/pulls",
      "PUT /repos/acme/app/pulls/**",
      "DELETE /repos/acme/app/pulls",
      "DELETE /repos/acme/app/pulls/**",
      "GET /repos/acme/app/pulls",
      "GET /repos/acme/app/pulls/**",
    ],
  );

  const mixedRendered = render(mixed, [...admit(mixed, openShellSandbox).credentialRequests]);
  expectCases(mixedRendered.endpoints, MIXED_WRITE_ADMITTED, MIXED_WRITE_REFUSED);
  const issuesOnlyRendered = render(uniform, [
    ...admit(uniform, openShellSandbox, issuesOnly).credentialRequests,
  ]);
  expectCases(issuesOnlyRendered.endpoints, ISSUES_ONLY_WRITE_ADMITTED, ISSUES_ONLY_WRITE_REFUSED);

  // A revision saved before Write subtrees existed stays approved and renders as it did.
  const retained = render(
    uniform,
    uniformRequests.filter(
      ({ requestPolicy }) =>
        !(
          requestPolicy?.type === "http" &&
          requestPolicy.method !== "GET" &&
          requestPolicy.path.endsWith("/**")
        ),
    ),
  );
  expectCases(
    retained.endpoints,
    [
      ["POST", "/repos/acme/app/pulls"],
      ["POST", "/repos/acme/app/issues"],
    ],
    UNIFORM_WRITE_ADMITTED.filter(([, path]) => !/\/(issues|pulls)$/u.test(path)),
  );
});
