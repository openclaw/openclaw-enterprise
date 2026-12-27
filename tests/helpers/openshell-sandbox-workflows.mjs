import { readTestVaultConfiguration } from "./vault-configuration.ts";
import { inferenceTemplateDestination } from "../../packages/contracts/src/index.ts";
import { createReplacementNodeObservation } from "./openshell-workspace-node-observation.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { runOpenShellStage } from "./openshell-stage.ts";
import { startPrivateModel } from "./openshell-private-model.ts";
import { caAndLeaf } from "./certificates.ts";
import { modelAccount } from "./model-account.ts";
import { observeCredentialPush, waitForAppliedProvider } from "./openshell-applied-provider.ts";
import { temporaryDirectory } from "./temporary-directory.ts";
import { hasOrderedDurableCommands } from "./openshell-durable-command-proof.ts";
import {
  assertOpenShellModelId,
  normalizeOpenShellModelId,
} from "../../scripts/ci/openshell-model-inputs.ts";
import { openShellGatewayErrorForm } from "../../scripts/ci/reporter-measurements.ts";
import { defaultAgentModel } from "../../apps/controller/src/console/agents/starter-model.mts";
import {
  failureSecrets,
  maskPrivateKeyLines,
  newestMatchingLogLines,
  redactLogLine,
} from "../../scripts/ci/failure-redaction.ts";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readString, record } from "./egress-observation-values.ts";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { isIP, isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAuthenticatedControllerRequest } from "../helpers/auth-session.ts";
import { ensureDevelopmentBootstrap } from "../helpers/bootstrap-installation.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createGatewaySessionEvidence } from "./plugin-gateway-session-evidence.ts";
import { assertNativeCronRunSucceeded } from "./native-cron-evidence.ts";
import {
  assertNoSecretMaterial,
  createNativePluginAssertions,
} from "./native-plugin-assertions.ts";
import {
  assertCodexPolicyChild,
  findCodexPolicyChild,
  findCodexPolicyReplyThread,
  readCodexPolicyAgent,
} from "./codex-policy-thread-evidence.ts";
import {
  assertExposedCodexInitializes,
  createOpenShellInstallationConfiguration,
  createOpenShellKubernetesFixture,
  createOpenShellTokenServiceInstallationConfiguration,
  createOpenShellServiceLoopbackLookup,
  OpenShellDeploymentFailedError,
  openShellAgentName,
  openShellGatewayName,
  openshellHash as hash,
  registerOpenShellInstallationCleanups,
  waitForOpenShellWorkerCompletion,
  waitForOpenShellRevisionActivation,
} from "../helpers/openshell-kubernetes-real.mjs";
import {
  startUpstreamGit,
  upstreamGitProbeScript,
  assertUpstreamGitRead,
  parseUpstreamGitResult,
} from "./openshell-upstream-git.ts";
import { containsModelCredential, observeFailedGatewayTurn } from "./openshell-model-outage.ts";
import { boundedTeardown } from "../helpers/bounded-teardown.ts";
import {
  deleteNamespaceExplained,
  discoverPodProxySourceCidrs,
  diagnosticDeadlineMs,
  diagnosticDeadlinePassed,
  diagnosticRequestTimeout,
  realClusterExclusions,
  retryKubectlRead,
  withinDiagnosticDeadline,
} from "../helpers/kubernetes-real.ts";
import {
  assertGatewayPolicyRunSucceeded,
  observeSandboxProbe,
  observedTurn,
  createOpenShellWorkerLogEmitter,
  workerFailureDetail,
  rethrowOpenShellFailure,
} from "../helpers/k3d-failure-diagnostics.ts";
import { assertDockerImageId } from "../../scripts/ci/k3d-image-admission.ts";
import { runDocker, waitForDockerLog } from "./runtime-image-docker.ts";
import { startWorkspaceGatewayRelayContainer } from "./workspace-gateway-relay-container.ts";
import { startWorkspaceGatewayHostRelay } from "./workspace-gateway-host-relay.ts";
import { issueServingCertificate } from "./keycloak-issuer-material.ts";
import { defaultKeycloakImage, startKeycloak } from "./keycloak-real.ts";
import {
  pollReplacementActivation,
  redeployOpenShellReplacement,
} from "./openshell-replacement-activation.ts";
import {
  diagnosticQueryTimeoutMs,
  writeWorkerCompletionDiagnostics,
} from "./openshell-worker-diagnostics.ts";

const executeFile = promisify(execFile);
const kubeconfigPath = process.env.OCC_TEST_KUBERNETES_KUBECONFIG;
const kubernetesContext = process.env.OCC_TEST_KUBERNETES_CONTEXT;
const runtimeImage = process.env.OCC_TEST_KUBERNETES_RUNTIME_IMAGE;
const gatewayImage = process.env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE ?? runtimeImage;
const codexImage =
  process.env.OCC_TEST_KUBERNETES_AGENT_IMAGE ??
  process.env.OCC_TEST_KUBERNETES_CODEX_IMAGE ??
  runtimeImage;
const fileDatabaseUrl = process.env.OCC_TEST_DATABASE_URL;
const openShellGatewayImage = process.env.OCC_TEST_OPENSHELL_GATEWAY_IMAGE;
const openShellSandboxImage = process.env.OCC_TEST_OPENSHELL_SANDBOX_IMAGE;
const openShellSupervisorImage = process.env.OCC_TEST_OPENSHELL_SUPERVISOR_IMAGE;
const openShellHelmPath = process.env.OCC_TEST_OPENSHELL_HELM;
const openShellHelmChart = process.env.OCC_TEST_OPENSHELL_HELM_CHART;
const providerModel = normalizeOpenShellModelId(
  process.env.OCC_TEST_OPENAI_MODEL ?? defaultAgentModel,
);
const openShellModelBaseUrl = process.env.OCC_TEST_OPENSHELL_MODEL_BASE_URL?.trim() || undefined;
const modelCredentialVariable =
  process.env.OCC_TEST_OPENSHELL_HARNESS === "openclaw" || openShellModelBaseUrl !== undefined
    ? "OPENAI_API_KEY"
    : "CODEX_ACCESS_TOKEN";
const modelCredential = process.env[modelCredentialVariable];
const modelSourceType = modelCredentialVariable === "CODEX_ACCESS_TOKEN" ? "codex-pat" : "openai";
const modelSecretField =
  modelCredentialVariable === "CODEX_ACCESS_TOKEN" ? "access_token" : "api_key";
// The model source's endpoint, which bounds where OpenShell inserts the model key.
const modelBaseUrl = (
  openShellModelBaseUrl ??
  (modelSourceType === "codex-pat"
    ? "https://chatgpt.com/backend-api/codex"
    : "https://api.openai.com/v1")
).replace(/\/$/u, "");
const modelEndpoint = URL.parse(modelBaseUrl);
if (!modelEndpoint) {
  throw new Error("The OpenShell model endpoint must be a valid absolute URL.");
}
const modelPort = Number(modelEndpoint.port || 443);
// Codex may finish its turn before the command ends. Allow time for the fixture relay
// to close a stalled Git tunnel after five seconds and for the tool to report the result.
// Longer commands can still outlive this grace and report an unknown outcome.
const codexCommandGraceMs = 14_000;
const selected =
  process.env.OCC_TEST_OPENSHELL_K3D_REAL === "1" ||
  [
    kubeconfigPath,
    kubernetesContext,
    gatewayImage,
    codexImage,
    fileDatabaseUrl,
    openShellGatewayImage,
    openShellSandboxImage,
    openShellSupervisorImage,
    openShellHelmPath,
    openShellHelmChart,
    openShellModelBaseUrl,
  ].some(Boolean);
const requiresOpenShellK3d = {
  skip: selected
    ? false
    : "Set OCC_TEST_OPENSHELL_K3D_REAL=1 with explicit k3d, PostgreSQL, OpenShell, real image, and model credential prerequisites.",
};
const initialWorkspaceContent = "# Initialized OpenShell workspace\n";
const installationName = "OpenClaw OpenShell SandboxDriver integration";
const authSecret = "openshell-sandbox-driver-auth-secret-32";
const authBaseURL = "https://console.oce.localhost";
const adminCredentials = Object.freeze({
  email: "admin-openshell-sandboxdriver@example.test",
  password: "openshell-sandboxdriver-admin-password",
});
const demoStatePath = process.env.OCC_K3D_DEMO_STATE?.trim() || undefined;
const demoControlUiPort = 18_888;
const demoConsolePort = 18_889;
let resolveDemoStop;
const demoStopping = new Promise((resolve) => {
  resolveDemoStop = resolve;
});
if (demoStatePath !== undefined) {
  process.once("SIGINT", resolveDemoStop);
  process.once("SIGTERM", resolveDemoStop);
}
const observerPoolConnectionTimeoutMs = 5_000;
const controllerRequire = createRequire(
  new URL("../../apps/controller/package.json", import.meta.url),
);

const fixture = createOpenShellKubernetesFixture({
  kubeconfigPath,
  kubernetesContext,
  gatewayImage,
  codexImage,
  databaseUrl: fileDatabaseUrl,
  openShellGatewayImage,
  openShellSandboxImage,
  openShellSupervisorImage,
  openShellHelmPath,
  openShellHelmChart,
  openShellChartVersion: process.env.OCC_TEST_OPENSHELL_CHART_VERSION,
  codexCommandGraceMs,
});
const {
  kubectl,
  resource,
  resources,
  createControllerIdentity,
  waitFor,
  validateOpenShellPrerequisites,
  readAgentTransportCredentials,
  waitForOpenShellGateway,
  installOpenShellGateway,
  startOpenShellGatewayPortForward,
  waitForManagedSandbox,
  managedHarnessNamespace,
  waitForManagedHarnessPod,
  assertManagedHarnessBinding,
  assertApprovedOpenShellPrivileges,
  assertRestrictedPodSecurity,
  assertGatewayBootstrapPolicies,
  assertNoSecretBytes,
  requestCodexTurnFromGatewayPod,
  readCodexThreadFromGatewayPod,
  startGatewayPortForward,
} = fixture;

/**
 * The Kubernetes API server's Pod proxy source, which Compute admits to each workload's private
 * status port for deployment diagnostics and startup evidence. The lane runs one k3s server,
 * whose API server reaches a local Pod over the cni0 bridge, so the source is that bridge's
 * address, as `occ dev up` derives it. A configured lane value takes precedence.
 */
export async function apiServerPodProxySourceCidrs() {
  const configured = (process.env.OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS ?? "")
    .split(",")
    .map((cidr) => cidr.trim())
    .filter(Boolean);
  if (configured.length > 0) {
    return configured;
  }
  return discoverPodProxySourceCidrs(kubectl);
}

export async function createScopedController(context, identifier, platformNamespace, kubeconfig) {
  const suffix = hash(identifier);
  const account = "openclaw-production-controller";
  const namespaceRole = `oce-openshell-namespaces-${suffix}`;
  const tenantRole = `oce-openshell-tenant-${suffix}`;
  const binding = `oce-openshell-controller-${suffix}`;
  const apiNamespaceRole = `oce-openshell-secret-namespaces-${suffix}`;
  const apiSecretRole = `oce-openshell-secrets-${suffix}`;
  const apiBinding = `oce-openshell-secret-api-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), "openclaw-openshell-controller-"));
  context.after(async () => {
    await kubectl("delete", "clusterrolebinding", binding, apiBinding, "--ignore-not-found=true");
    await kubectl(
      "delete",
      "clusterrole",
      namespaceRole,
      tenantRole,
      apiNamespaceRole,
      apiSecretRole,
      "--ignore-not-found=true",
    );
    await rm(directory, { recursive: true, force: true });
  });

  await kubectl(
    "create",
    "clusterrole",
    namespaceRole,
    "--verb=create,get,list,patch,delete",
    "--resource=namespaces",
  );
  await kubectl(
    "create",
    "clusterrole",
    tenantRole,
    "--verb=create,get,list,patch,delete",
    "--resource=configmaps,serviceaccounts,services,resourcequotas,limitranges",
  );
  await kubectl(
    "patch",
    "clusterrole",
    tenantRole,
    "--type=json",
    "--patch",
    JSON.stringify([
      {
        op: "replace",
        path: "/rules",
        value: [
          {
            apiGroups: [""],
            resources: [
              "configmaps",
              "serviceaccounts",
              "services",
              "resourcequotas",
              "limitranges",
            ],
            verbs: ["get", "list", "create", "patch", "delete"],
          },
          // This fixture identity also serves the Configuration Driver, which replaces ConfigMaps.
          { apiGroups: [""], resources: ["configmaps"], verbs: ["update"] },
          // As the chart's tenant worker role: a Pod annotation syncs a running Gateway's
          // workspace node at once, and its private status port answers through the Pod proxy.
          { apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch", "patch"] },
          { apiGroups: [""], resources: ["pods/proxy"], verbs: ["get"] },
          // The API's Compute Driver also runs as this identity, so it takes the runtime log
          // reads that the chart grants the API through its tenant API role.
          { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
          { apiGroups: [""], resources: ["events"], verbs: ["get", "list"] },
          {
            apiGroups: [""],
            resources: ["persistentvolumeclaims"],
            verbs: ["get", "create", "patch", "delete"],
          },
          {
            apiGroups: ["apps"],
            resources: ["deployments"],
            verbs: ["get", "list", "create", "patch", "delete"],
          },
          {
            apiGroups: ["networking.k8s.io"],
            resources: ["networkpolicies"],
            verbs: ["get", "list", "create", "patch", "delete"],
          },
          {
            apiGroups: ["discovery.k8s.io"],
            resources: ["endpointslices"],
            verbs: ["get", "list"],
          },
          {
            apiGroups: [""],
            resources: ["secrets"],
            verbs: ["get", "create", "update", "delete"],
          },
          {
            apiGroups: ["gateway.networking.k8s.io"],
            resources: ["httproutes"],
            verbs: ["get", "create", "patch", "delete"],
          },
          {
            apiGroups: ["gateway.envoyproxy.io"],
            resources: ["securitypolicies"],
            verbs: ["get", "create", "patch", "delete"],
          },
        ],
      },
    ]),
  );
  const identity = await createControllerIdentity({
    directory,
    platformNamespace,
    kubeconfig,
    account,
    clusterRole: namespaceRole,
    clusterRoleBinding: binding,
    context: `openshell-production-${suffix}`,
  });
  const tokenMintedAt = new Date().toISOString();
  await kubectl(
    "create",
    "clusterrole",
    apiNamespaceRole,
    "--verb=get,list",
    "--resource=namespaces",
  );
  await kubectl(
    "create",
    "clusterrole",
    apiSecretRole,
    "--verb=get,create,patch,update,delete",
    "--resource=secrets",
  );
  const apiIdentity = await createControllerIdentity({
    directory,
    platformNamespace,
    kubeconfig,
    account: "openclaw-secret-api",
    clusterRole: apiNamespaceRole,
    clusterRoleBinding: apiBinding,
    context: `openshell-secret-api-${suffix}`,
  });
  return { ...identity, tokenMintedAt, tenantRole, apiSecretRole, apiIdentity };
}

function nativeGatewayConfiguration(gateway, gatewayAuth) {
  return {
    ...gateway,
    auth: {
      ...gatewayAuth.auth,
      password: gateway.auth.password,
    },
    allowRealIpFallback: gatewayAuth.allowRealIpFallback,
    trustedProxies: gatewayAuth.trustedProxies,
  };
}

function nativeCodexConfiguration(gatewayAuth) {
  const configuration = createHarnessConfiguration("codex", providerModel);
  if (gatewayAuth !== undefined) {
    configuration.gateway = nativeGatewayConfiguration(configuration.gateway, gatewayAuth);
  }
  // Native Codex tools are one capability; a narrow allowlist disables that surface.
  // OpenShell supplies the filesystem and network boundaries verified below.
  configuration.tools = { profile: "full" };
  return configuration;
}

function nativeOpenClawConfiguration(gatewayAuth, controlUiOrigins = []) {
  const configuration = createHarnessConfiguration("openclaw", providerModel);
  configuration.models.providers.openai.baseUrl = modelBaseUrl;
  configuration.models.providers.openai.models[0].input = ["text", "image"];
  configuration.secrets = {
    providers: {
      model: {
        source: "env",
        allowlist: ["OPENAI_API_KEY"],
      },
    },
  };
  configuration.models.providers.openai.apiKey = {
    source: "env",
    provider: "model",
    id: "OPENAI_API_KEY",
  };
  if (gatewayAuth !== undefined) {
    configuration.gateway = nativeGatewayConfiguration(configuration.gateway, gatewayAuth);
    if (controlUiOrigins.length !== 0) {
      configuration.gateway.controlUi = { enabled: true, allowedOrigins: controlUiOrigins };
    }
  }
  return configuration;
}

function workspaceGatewayHostname(workspaceGateway) {
  return `occ-gateway-${hash(
    `${workspaceGateway.routing.gatewayNamespace}/${workspaceGateway.routing.gatewayName}`,
  )}.${workspaceGateway.routing.envoyNamespace}.svc.cluster.local`;
}

async function assertWorkerCompleted(options) {
  try {
    await waitForOpenShellWorkerCompletion(waitFor, options);
  } catch (error) {
    await writeWorkerCompletionDiagnostics(options);
    throw error;
  }
}

// TODO(OpenShell native workload projections): remove this integration-only bridge once
// OpenShell can receive SecretKeyRefs, projected ServiceAccount tokens, and immutable
// plugin-runtime ConfigMaps directly from HarnessWorkloadRequirements.
function assertNoProjectedAgentIdentity(pod) {
  const container = pod.spec.containers.find(({ name }) => name === "agent");
  assert.ok(container, "the OpenShell Sandbox must provide its Agent container.");
  assert.equal(
    (pod.spec.volumes ?? []).some(({ name }) => name === "openclaw-service-principal"),
    false,
    "disabled workload identity must not create an Agent token projection.",
  );
  assert.equal(
    (container.volumeMounts ?? []).some(
      ({ mountPath, name }) =>
        name === "openclaw-service-principal" ||
        mountPath === "/var/run/secrets/kubernetes.io/serviceaccount",
    ),
    false,
    "the Agent container must not receive projected or infrastructure ServiceAccount tokens.",
  );
}

async function assertModelKeyIsPlaceholderOnly(namespace, pod, modelKey, variable) {
  const container = pod.spec.containers.find(({ name }) => name === "agent");
  assert.ok(container, "the OpenShell Sandbox must provide its Agent container.");
  const script = [
    'const fs = require("node:fs");',
    'const { createHash } = require("node:crypto");',
    "const keyDigest = process.argv[1];",
    'const digest = (value) => createHash("sha256").update(value).digest("hex");',
    "const values = [];",
    "let leaked = false;",
    'for (const entry of fs.readdirSync("/proc")) {',
    "  if (!/^[0-9]+$/.test(entry)) continue;",
    "  let environ;",
    '  try { environ = fs.readFileSync(`/proc/${entry}/environ`, "utf8"); } catch { continue; }',
    '  for (const variable of environ.split("\\0")) {',
    '    const separator = variable.indexOf("=");',
    "    if (separator > 0 && digest(variable.slice(separator + 1)) === keyDigest) leaked = true;",
    `    if (variable.startsWith(${JSON.stringify(variable + "=")})) values.push(variable.slice(${variable.length + 1}));`,
    "  }",
    "}",
    ...(variable === "CODEX_ACCESS_TOKEN"
      ? [
          'const auth = JSON.parse(fs.readFileSync("/opt/oce/managed/private/home/.codex/auth.json", "utf8"));',
          'if (digest(auth.personal_access_token ?? "") === keyDigest) leaked = true;',
          'values.push(auth.personal_access_token ?? "");',
        ]
      : []),
    "process.stdout.write(JSON.stringify({",
    "  leaked,",
    "  count: values.length,",
    '  placeholders: values.every((value) => value.startsWith("openshell:resolve:env:")),',
    "}));",
  ].join("\n");
  const observed = JSON.parse(
    await kubectl(
      "exec",
      pod.metadata.name,
      "--namespace",
      namespace,
      "--container",
      container.name,
      "--",
      "node",
      "-e",
      script,
      createHash("sha256").update(modelKey).digest("hex"),
    ),
  );
  assert.equal(observed.leaked, false, "no Harness process environment may hold the model key.");
  assert.ok(observed.count > 0, "the Harness must receive the OpenShell credential placeholder.");
  assert.equal(
    observed.placeholders,
    true,
    "The model credential must be an OpenShell placeholder.",
  );
}

function throwOpenShellAbortReason(signal) {
  if (!signal.aborted) {
    return;
  }
  throw signal.reason ?? new Error("OpenShell management port-forward operation was aborted.");
}

// The injected API request and the background Worker share the same Gateway client.
const credentialPush = new AsyncLocalStorage();

function createIntegrationSandboxDriverFactory(
  GrpcOpenShellGatewayClient,
  OpenShellGateway,
  {
    gatewayTrustPem,
    observeScratchEffect,
    onGatewayInstall,
    sandboxAddresses,
    upstreamProxy,
    workspaceCaPem,
  },
) {
  const gatewayState = new Map();
  const endpointClients = new Map();

  function clientForEndpoint(endpoint) {
    const existing = endpointClients.get(endpoint);
    if (existing !== undefined) {
      return existing;
    }
    // OCC reports gateway failures only as DEPENDENCY_UNAVAILABLE. Record which call failed and
    // its gRPC status, never request contents, so a registration regression is actionable.
    const client = new GrpcOpenShellGatewayClient({ endpoint, sandboxAddresses });
    const created = new Proxy(client, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        return async (...args) => {
          const push = credentialPush.getStore();
          if (push) {
            const result = await push.call(property, () => value.apply(target, args), args);
            // Preparation returns the authenticated write. The Proxy calls it after authorization.
            if (property === "prepareProviderCredentialUpdate") {
              return (...write) =>
                push.call("updateProviderCredentialsConditionally", () => result(...write));
            }
            return result;
          }
          const annotations =
            observeScratchEffect !== undefined && property === "createSandbox"
              ? args[0].annotations
              : undefined;
          const revision = annotations && {
            id: annotations["openclaw.dev/revision-id"],
            agentId: annotations["openclaw.dev/agent-id"],
            namespaceId: annotations["openclaw.dev/namespace-id"],
          };
          try {
            if (revision !== undefined) {
              observeScratchEffect?.("sandbox-create-attempt", revision);
            }
            const result = await value.apply(target, args);
            if (revision !== undefined) {
              observeScratchEffect?.("sandbox-created", revision);
            }
            return result;
          } catch (error) {
            process.stderr.write(
              `OpenShell gateway ${String(property)} failed: ${error?.code ?? ""} ${error?.details ?? error?.message}\n`,
            );
            throw error;
          }
        };
      },
    });
    endpointClients.set(endpoint, created);
    return created;
  }

  // Each namespace owns a disposable gateway reached through its current port-forward, so the
  // shared Backend resolves that endpoint at call time for all bundled clients.
  const createBackend = (definition) => {
    const configuredGateway = new OpenShellGateway(definition.configuration);
    return Object.freeze({
      id: definition.id,
      drivers: definition.drivers,
      client: {
        publicRootCertificate: () => configuredGateway.publicRootCertificate(),
        placement(namespaceName) {
          if (namespaceName === undefined) {
            return undefined;
          }
          // Match the real per-Namespace Helm release, preserving the Backend's host checks.
          return new OpenShellGateway({
            serviceName: `openshell-${hash(namespaceName, 10)}`,
          }).placement(namespaceName);
        },
        clientForNamespace(namespaceName) {
          const state = gatewayState.get(namespaceName);
          assert.ok(state, `OpenShell gateway for namespace ${namespaceName} was not initialized.`);
          return clientForEndpoint(state.endpoint);
        },
        close() {
          for (const client of endpointClients.values()) {
            client.close();
          }
          endpointClients.clear();
        },
      },
    });
  };
  const provisioningFailures = new Map();

  async function stopGatewayForward(namespaceName, expectedState) {
    const state = gatewayState.get(namespaceName);
    if (state === undefined || (expectedState !== undefined && state !== expectedState)) {
      return;
    }
    gatewayState.delete(namespaceName);
    await state.forward.stop();
  }

  async function disposeGatewayForwards() {
    const cleanup = await Promise.allSettled(
      [...gatewayState.entries()].map(([namespaceName, state]) =>
        stopGatewayForward(namespaceName, state),
      ),
    );
    const failures = cleanup.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(failures.map(({ reason }) => reason));
    }
  }

  async function endpointForNamespace(context) {
    const namespaceName = context.namespace.name;
    throwOpenShellAbortReason(context.signal);
    const prior = gatewayState.get(namespaceName);
    if (prior !== undefined) {
      return prior.endpoint;
    }
    let ownedState;
    const stopOwnedForward = () => {
      if (ownedState === undefined) {
        return;
      }
      void stopGatewayForward(namespaceName, ownedState).catch((error) => {
        process.stderr.write(
          `OpenShell management port-forward abort cleanup failed for ${namespaceName}: ${error.message}\n`,
        );
      });
    };
    context.signal.addEventListener("abort", stopOwnedForward, { once: true });
    try {
      throwOpenShellAbortReason(context.signal);
      await onGatewayInstall(namespaceName);
      await installOpenShellGateway(namespaceName, {
        workspaceCaPem,
        ...(gatewayTrustPem === undefined ? {} : { extraTrustPem: gatewayTrustPem }),
        ...(upstreamProxy === undefined ? {} : { upstreamProxy }),
      });
      throwOpenShellAbortReason(context.signal);
      const forward = await startOpenShellGatewayPortForward(namespaceName);
      ownedState = { endpoint: forward.url, forward };
      gatewayState.set(namespaceName, ownedState);
      if (context.signal.aborted) {
        await stopGatewayForward(namespaceName, ownedState);
        throwOpenShellAbortReason(context.signal);
      }
      return ownedState.endpoint;
    } catch (error) {
      if (ownedState !== undefined) {
        await stopGatewayForward(namespaceName, ownedState);
      }
      throw error;
    } finally {
      // Once established, the shared management connection belongs to this fixture.
      // Worker restarts cancel an operation, but the API still needs the same gateway.
      context.signal.removeEventListener("abort", stopOwnedForward);
    }
  }

  function recordHarnessProvision({ revision, requirements }) {
    observeScratchEffect?.("harness-provision", revision, {
      scratchMounts: requirements.workspaceMounts
        .filter(({ mountPath }) => mountPath === "/sandbox/scratch")
        .map(({ claimName, subPath, mountPath }) => ({ claimName, subPath, mountPath })),
    });
  }

  function observeBundledSandbox(sandbox) {
    // Keep the Loader-selected instance shared by Compute, the Namespace lifecycle,
    // and native delivery. The fixture supplies the per-Namespace Helm endpoint.
    const { ensureNamespace, provisionStagedHarness, cleanup } = sandbox;
    sandbox.ensureNamespace = async (context) => {
      await endpointForNamespace(context);
      return await ensureNamespace.call(sandbox, context);
    };
    sandbox.provisionStagedHarness = async (context) => {
      recordHarnessProvision(context);
      try {
        await endpointForNamespace(context);
        return await provisionStagedHarness.call(sandbox, context);
      } catch (error) {
        if (!provisioningFailures.has(context.revision.id)) {
          provisioningFailures.set(context.revision.id, error);
        }
        throw error;
      }
    };
    sandbox.cleanup = async (context) => {
      try {
        return await cleanup.call(sandbox, context);
      } finally {
        if (context.revision === undefined) {
          await stopGatewayForward(context.namespace.name);
        }
      }
    };
  }

  // An independent read of the Namespace gateway's own state, for assertions.
  const gatewayClientForNamespace = (namespaceName, auth) => {
    const state = gatewayState.get(namespaceName);
    assert.ok(state, `OpenShell gateway for namespace ${namespaceName} was not initialized.`);
    if (auth !== undefined) {
      return new GrpcOpenShellGatewayClient({ endpoint: state.endpoint, auth, sandboxAddresses });
    }
    return clientForEndpoint(state.endpoint);
  };
  // After the Namespace gateway Pod is replaced, its port-forward has ended. A new one keeps the
  // gateway's Sandbox ServiceAccount; Backend clients resolve the endpoint at call time.
  const restartGatewayForward = async (namespaceName) => {
    const prior = gatewayState.get(namespaceName);
    assert.ok(prior, `OpenShell gateway for namespace ${namespaceName} was not initialized.`);
    await stopGatewayForward(namespaceName, prior);
    const forward = await startOpenShellGatewayPortForward(namespaceName);
    gatewayState.set(namespaceName, { endpoint: forward.url, forward });
  };
  return {
    createBackend,
    observeBundledSandbox,
    gatewayClientForNamespace,
    restartGatewayForward,
    disposeGatewayForwards,
    provisioningFailures,
  };
}

export function withFirstPrepareRevisionFailureDiagnostic(computeDriver, observeScratchEffect) {
  let reported = false;
  return new Proxy(computeDriver, {
    get(target, property) {
      if (property === "prepareRevision") {
        return async (...args) => {
          observeScratchEffect?.("compute-prepare", args[0]);
          try {
            return await target.prepareRevision(...args);
          } catch (error) {
            if (!reported) {
              reported = true;
              const message =
                error.message ===
                "The OpenShell compatibility proof is waiting for the Gateway node setup projection."
                  ? "OpenShell integration: waiting for the Gateway node setup projection; Compute will retry."
                  : `OpenShell integration: initial Compute prepareRevision failed: ${redactLogLine(error.message, failureSecrets([process.env]), 800)}`;
              process.stderr.write(`${message}\n`);
            }
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// The Kubernetes client's rejection of a request the API server refused to authenticate.
function isKubernetesUnauthorized(error) {
  return error?.code === 401 || /^HTTP-Code: 401$/m.test(String(error?.message));
}

// Whether the test's bounded teardown has begun, for the 401 diagnostic below.
let teardownStarted = () => false;

// Finding 1711: a 401 on prepareRevision names no credential. On the first one, `tokenSources()`
// names the credentials the call may have used, by name and kind, never a value.
function withUnauthorizedTokenSourceDiagnostic(computeDriver, tokenSources) {
  let reported = false;
  return new Proxy(computeDriver, {
    get(target, property) {
      if (property === "prepareRevision") {
        return async (...args) => {
          try {
            return await target.prepareRevision(...args);
          } catch (error) {
            if (!reported && isKubernetesUnauthorized(error)) {
              reported = true;
              process.stderr.write(
                `OpenShell integration: Compute prepareRevision got HTTP 401; token sources: ${JSON.stringify(tokenSources())}\n`,
              );
            }
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function createInstallationSecretNamespace(
  context,
  platformNamespace,
  controller,
  workspaceGateway,
  authorization,
) {
  const namespace = `${platformNamespace}-secrets`;
  await kubectl("create", "namespace", namespace);
  context.after(() => deleteNamespaceExplained(kubectl, namespace));

  // Match the production chart's installation Secret store and keep Gateway Secrets separate.
  for (const [account, verbs] of [
    [controller.apiIdentity.account, ["get", "create", "update", "delete"]],
    [controller.account, ["get", "delete"]],
  ]) {
    const role = `${account}-installation-secrets`;
    await kubectl(
      "create",
      "role",
      role,
      "--namespace",
      namespace,
      `--verb=${verbs.join(",")}`,
      "--resource=secrets",
    );
    await kubectl(
      "create",
      "rolebinding",
      role,
      "--namespace",
      namespace,
      `--role=${role}`,
      `--serviceaccount=${platformNamespace}:${account}`,
    );

    for (const [resourceAttributes, allowed] of [
      ...["get", "create", "update", "delete", "list", "watch"].map((verb) => [
        { namespace, verb },
        verbs.includes(verb),
      ]),
      ...[
        workspaceGateway.caSecretName,
        workspaceGateway.tlsSecretName,
        workspaceGateway.apiKeySecretName,
      ].map((name) => [{ namespace: platformNamespace, verb: "get", name }, false]),
    ]) {
      const { status } = await authorization.createSubjectAccessReview({
        body: {
          apiVersion: "authorization.k8s.io/v1",
          kind: "SubjectAccessReview",
          spec: {
            user: `system:serviceaccount:${platformNamespace}:${account}`,
            groups: [
              "system:serviceaccounts",
              `system:serviceaccounts:${platformNamespace}`,
              "system:authenticated",
            ],
            resourceAttributes: { resource: "secrets", ...resourceAttributes },
          },
        },
      });
      assert.ok(status && !status.evaluationError, "Authorizer must evaluate Secret access.");
      assert.equal(
        status.allowed,
        allowed,
        `Unexpected Secret access for ${account}: ${resourceAttributes.verb} in ${resourceAttributes.namespace}.`,
      );
    }
  }
  return namespace;
}

function assertModelCredentialResponse(response, credential) {
  assertNoSecretMaterial(
    response,
    [JSON.stringify(credential).slice(1, -1)],
    "Model credential response must omit credential bytes.",
  );
}

async function prepareProductionInstallation(
  context,
  {
    harnessId = "codex",
    controllerPort,
    controlUiOrigin,
    gatewayManagedMode,
    withTokenService = false,
    withPolicyIssuer = false,
    withUpstream = false,
    privateModelAccount,
    withScratch = false,
    databaseUrl = fileDatabaseUrl,
    platform,
  } = {},
) {
  if (process.env.OCC_TEST_OPENSHELL_K3D_REAL === "1") {
    assertOpenShellModelId(providerModel);
  }
  // Both refusal cases require redirectable DNS. Never count a skipped control as a pass.
  if (withUpstream) {
    assert.ok(
      modelEndpointSupportsDnsProofs(),
      "The upstream test needs a model hostname for both DNS controls.",
    );
    assert.ok(
      modelEndpoint.hostname.includes(".") && modelEndpoint.hostname !== "github.com",
      "The model host must not bypass the fixture's Git relay.",
    );
  }
  const credential = privateModelAccount ? randomUUID() : modelCredential;
  const kubeconfig = await validateOpenShellPrerequisites(credential);
  const excludedCidrs = await realClusterExclusions(kubectl);
  const identifier = randomUUID();
  const platformNamespace = `oce-openshell-${hash(identifier)}`;
  await kubectl("create", "namespace", platformNamespace);
  context.after(async () => {
    await kubectl(
      "delete",
      "namespace",
      platformNamespace,
      "--ignore-not-found=true",
      "--wait=true",
      "--timeout=120s",
    );
  });
  const gatewayHelpers = {
    kubectl,
    applyManifest: fixture.applyManifest,
    resource,
    resources,
    waitFor,
    startPortForwardTarget: fixture.startPortForwardTarget,
  };
  // Discovery and prerequisite refusals never need the Kubernetes SDK.
  const { createEnvoyWorkspaceGatewayPlan, ensureEnvoyGatewayControllers } =
    await import("./envoy-workspace-gateway.mjs");
  await ensureEnvoyGatewayControllers(gatewayHelpers);
  const workspaceGateway = await createEnvoyWorkspaceGatewayPlan(
    context,
    { platformNamespace },
    gatewayHelpers,
  );
  // The controlled server uses a synthetic key and a certificate from the same
  // disposable issuer as the workspace Gateway. Never send a live key to it.
  const privateModel = privateModelAccount
    ? await startPrivateModel({
        ...gatewayHelpers,
        context,
        namespace: platformNamespace,
        issuerName: workspaceGateway.caIssuerName,
        network: kubernetesContext,
        image: process.env.OCC_DOCKER_RUNTIME_IMAGE,
        account: privateModelAccount,
        harnessId,
        credential,
      })
    : undefined;
  workspaceGateway.routing.endpointPort = await startWorkspaceGatewayHostRelay(
    context,
    workspaceGateway,
    { ...gatewayHelpers, gatewayImage },
  );
  const controller = await createScopedController(
    context,
    identifier,
    platformNamespace,
    kubeconfig,
  );
  const [
    { default: pg },
    { PostgresPlatformState },
    { loadInstallationConfiguration },
    { composeProduction },
    { createControllerWorker },
    { kubernetesNamespaceName },
    { openShellEndpointAddresses },
    { GrpcOpenShellGatewayClient },
    { OpenShellGateway },
    { AuthorizationV1Api, KubeConfig },
  ] = await Promise.all([
    import("pg"),
    import("../../packages/occ/src/state/postgres-state.ts"),
    import("../../apps/controller/src/composition/installation-config.ts"),
    import("../../apps/controller/src/composition/production.ts"),
    import("../../apps/controller/src/worker.ts"),
    import("../../apps/controller/src/drivers/compute/kubernetes/index.ts"),
    import("../../apps/controller/src/drivers/sandbox/openshell/endpoint-addresses.ts"),
    import("../../apps/controller/src/backends/openshell/gateway-client.ts"),
    import("../../apps/controller/src/backends/openshell/backend.ts"),
    import(controllerRequire.resolve("@kubernetes/client-node")),
  ]);

  // The test operator checks scoped Secret access separately from the controller clients.
  const operatorConfiguration = new KubeConfig();
  operatorConfiguration.loadFromFile(kubeconfigPath);
  operatorConfiguration.setCurrentContext(kubernetesContext);

  const buildInstallation = withTokenService
    ? createOpenShellTokenServiceInstallationConfiguration
    : createOpenShellInstallationConfiguration;
  const configuration = buildInstallation({
    authentication: controller.authentication,
    excludedCidrs,
    platformNamespace,
    gatewayImage,
    codexImage,
    cluster: "k3d-openshell-sandboxdriver",
  });
  if (platform) {
    configuration.drivers.platform = platform.registrations;
    configuration.platformPolicy = platform.policy;
  }
  const vaultConfigurationFile = withTokenService
    ? process.env.OCC_TEST_VAULT_CONFIGURATION_FILE
    : undefined;
  if (vaultConfigurationFile !== undefined) {
    configuration.drivers.secret = {
      id: "vault-kv-v2",
      configuration: await readTestVaultConfiguration(vaultConfigurationFile),
    };
  }
  // The test operator installs the per-tenant Gateway. OpenShell owns the
  // persistent workspace, so no tenant PVC is included in the Sandbox request.
  configuration.drivers.sandbox.configuration.gateway = {};
  const installationSecretNamespace = withTokenService
    ? await createInstallationSecretNamespace(
        context,
        platformNamespace,
        controller,
        workspaceGateway,
        operatorConfiguration.makeApiClient(AuthorizationV1Api),
      )
    : undefined;
  const directory = await mkdtemp(join(tmpdir(), "oce-openshell-sandboxdriver-"));
  const startupPath = join(directory, "installation.json");
  // The Codex scenario runs a second Agent beside the first. Each Agent holds about 7 GiB of
  // limits: its 4 GiB Gateway, its Harness and the 1 GiB OpenShell supervisor. A rolling
  // replacement of a Gateway briefly holds another 4 GiB.
  if (!privateModel && modelSourceType === "openai") {
    configuration.drivers.compute.configuration.runtime.modelProvider = {
      protocol: "openai-responses",
      baseUrl: modelBaseUrl,
    };
  }
  configuration.drivers.compute.configuration.resources.namespace.quota["limits.memory"] = "20Gi";
  configuration.drivers.compute.configuration.network.pluginStatusProxySourceCidrs =
    await apiServerPodProxySourceCidrs();
  if (harnessId === "openclaw") {
    configuration.drivers.compute.configuration.runtime.nativeOpenClawSessionCapacity = 2;
    // The node and two retained session workers share one container; the single-Harness
    // 2 GiB budget OOM-kills the second turn. Keep Compute and Sandbox budgets aligned.
    configuration.drivers.compute.configuration.resources.agent.limits.memory = "6Gi";
    configuration.drivers.sandbox.configuration.kubernetes.agentResources.limits.memory =
      configuration.drivers.compute.configuration.resources.agent.limits.memory;
    configuration.drivers.compute.configuration.resources.namespace.quota["limits.memory"] = "16Gi";
    if (!withTokenService) {
      configuration.drivers.credential_gateway.configuration.binaries = ["/usr/local/bin/node"];
    }
  }
  configuration.drivers.compute.configuration.servicePrincipalCredentials = { mode: "disabled" };
  // The policy-scope checks use a disposable issuer with a private CA.
  const keycloak = withPolicyIssuer
    ? await startKeycloak({
        context,
        kubectl,
        waitFor,
        startPortForwardTarget: fixture.startPortForwardTarget,
        image: process.env.OCC_TEST_KEYCLOAK_IMAGE ?? defaultKeycloakImage,
        scopedClients: {
          "policy-reader": ["sandbox:read"],
          "policy-recommender": ["config:read"],
          "policy-writer": ["config:write"],
          "policy-no-scopes": [],
        },
      })
    : undefined;
  const upstreamGit = withUpstream
    ? await startUpstreamGit(context, kubectl, gatewayImage, modelEndpoint.hostname)
    : undefined;
  const untrustedTls = withUpstream ? await startUntrustedTlsObserver(context) : undefined;
  configuration.drivers.compute.configuration.gatewayRouting = workspaceGateway.routing;
  configuration.drivers.compute.configuration.network.gatewayTrustedProxyCidrs =
    workspaceGateway.nativeOptions.gatewayAuth.trustedProxies;
  delete configuration.drivers.compute.configuration.network.gatewayClients;
  // The Sandbox Driver adds each Harness's workspace-node enrollment rule;
  // a second rule for the same host and port is ambiguous.
  // Only Kubernetes custody uses different API and Worker kubeconfigs.
  if (vaultConfigurationFile === undefined) {
    configuration.drivers.secret.configuration.authentication = controller.authentication;
  }
  const gatewayApiKeyPath = join(directory, "workspace-gateway-api-key");
  await writeFile(gatewayApiKeyPath, workspaceGateway.apiKey, { mode: 0o600 });
  const driverEnvironment = {
    OCC_GATEWAY_API_KEY_PATH: gatewayApiKeyPath,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    ...(installationSecretNamespace === undefined
      ? {}
      : { OCC_INSTALLATION_SECRET_NAMESPACE: installationSecretNamespace }),
  };
  const workerStartupPath = join(directory, "worker-installation.json");
  await writeFile(workerStartupPath, JSON.stringify(configuration), { mode: 0o600 });
  const apiConfiguration = structuredClone(configuration);
  if (vaultConfigurationFile === undefined) {
    apiConfiguration.drivers.secret.configuration.authentication =
      controller.apiIdentity.authentication;
  }
  await writeFile(startupPath, JSON.stringify(apiConfiguration), { mode: 0o600 });
  // Observe calls at the real preparation and provider boundaries, before delegation.
  // Keeping one ledger across worker compositions also catches transient effects that
  // final Kubernetes lists would miss after a refusal cleaned them up.
  const scratchEffects = [];
  const observeScratchEffect = withScratch
    ? (stage, revision, details = {}) => {
        scratchEffects.push({
          stage,
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          revisionId: revision.id,
          observedAt: new Date().toISOString(),
          ...details,
        });
      }
    : undefined;
  const createSandboxDriver = createIntegrationSandboxDriverFactory(
    GrpcOpenShellGatewayClient,
    OpenShellGateway,
    {
      // The loopback transport must use the same destination checks as the installed Backend.
      sandboxAddresses: openShellEndpointAddresses(excludedCidrs),
      observeScratchEffect,
      async onGatewayInstall(workspace) {
        context.after(
          await fixture.allowManagedSupervisorRoute(workspace, workspaceGateway.routing),
        );
      },
      ...(keycloak === undefined ? {} : { gatewayTrustPem: keycloak.caPem }),
      upstreamProxy: upstreamGit?.upstreamProxy,
      workspaceCaPem: withUpstream || privateModel ? workspaceGateway.caPem : undefined,
    },
  );
  const loadDrivers = async (path) => {
    const loaded = await loadInstallationConfiguration({
      mode: "production",
      processRole: path === workerStartupPath ? "worker" : "api",
      environment: { ...driverEnvironment, OCC_CONFIG_PATH: path },
      createOpenShellBackend: createSandboxDriver.createBackend,
      ...(withTokenService ? {} : { createSandboxDriver }),
    });
    if (withTokenService) {
      const registration = loaded.credentialDeliveryRegistration;
      assert.equal(loaded.installation.drivers.token_service?.id, "occ");
      assert.equal(registration?.require("sandbox"), loaded.sandboxDriver);
      assert.equal(registration?.require("credential_proxy").id, loaded.sandboxDriver.id);
      createSandboxDriver.observeBundledSandbox(loaded.sandboxDriver);
    }
    return loaded;
  };
  const loadApiDrivers = () => loadDrivers(startupPath);
  const drivers = await loadApiDrivers();
  // Names and kinds only: no credential value reaches the log.
  const tokenSources = () => ({
    compute: {
      kubeconfigContext: controller.authentication.context,
      user: `system:serviceaccount:${platformNamespace}:${controller.account}`,
      kind: "ServiceAccount token (kubectl create token, default lifetime)",
      mintedAt: controller.tokenMintedAt,
    },
    sandboxOperator: { kubeconfigContext: kubernetesContext, kind: "test operator kubeconfig" },
    teardownStarted: teardownStarted(),
  });
  const replacementNode = withUpstream ? createReplacementNodeObservation() : undefined;
  const loadWorkerDrivers = async () => {
    const loaded = await loadDrivers(workerStartupPath);
    if (!withTokenService) {
      assert.equal(loaded.credentialGatewayDriver?.id, configuration.drivers.credential_gateway.id);
    }
    // A worker retry intentionally exposes only DEPENDENCY_UNAVAILABLE. Preserve the first
    // underlying Compute failure so a real-runtime regression is actionable rather than a timeout.
    return {
      workerDrivers: loaded,
      diagnosticWorkerDrivers: {
        ...loaded,
        computeDriver: withUnauthorizedTokenSourceDiagnostic(
          withFirstPrepareRevisionFailureDiagnostic(
            replacementNode?.wrap(loaded.computeDriver) ?? loaded.computeDriver,
            observeScratchEffect,
          ),
          tokenSources,
        ),
      },
    };
  };
  const initialWorkerDrivers = await loadWorkerDrivers();
  assert.equal(drivers.sandboxDriver?.capability, "sandbox");
  assert.equal(drivers.sandboxDriver?.id, configuration.drivers.sandbox.id);
  if (!withTokenService) {
    assert.equal(drivers.credentialGatewayDriver?.capability, "credential_gateway");
  }
  const observerPool = new pg.Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: observerPoolConnectionTimeoutMs,
    statement_timeout: diagnosticQueryTimeoutMs,
  });
  let workerPool;
  let worker;
  let productionApp;
  let controllerUrl;
  let placement;
  let gatewayPlacement;
  registerOpenShellInstallationCleanups(context, {
    workerStop: async () => {
      if (worker !== undefined) {
        await worker.stop();
      } else if (workerPool !== undefined) {
        await workerPool.end();
      }
    },
    portForwards: () => createSandboxDriver.disposeGatewayForwards(),
    productionApp: async () => {
      if (productionApp !== undefined) {
        await productionApp.close();
      }
      // Once OCC stops, the private endpoint and Secret store can drain alongside
      // the Sandbox. Their registered cleanups still wait for both deletions.
      if (privateModel) {
        await kubectl(
          "delete",
          "namespace",
          platformNamespace,
          installationSecretNamespace,
          "--wait=false",
          "--ignore-not-found=true",
        );
      }
    },
    observerPool: () => observerPool.end(),
    workloadNamespace: async () => {
      if (placement !== undefined) {
        try {
          await fixture.removeManagedOpenShellGateway(placement);
        } finally {
          await deleteNamespaceExplained(kubectl, placement);
        }
      }
    },
    temporaryDirectory: () => rm(directory, { recursive: true, force: true }),
  });

  const existing = await new PostgresPlatformState(observerPool).loadInstallation();
  const controllerAuthBaseURL =
    controllerPort === undefined ? authBaseURL : `https://console.oce.localhost:${controllerPort}`;
  if (existing !== undefined) {
    assert.equal(existing.name, installationName);
  } else {
    await ensureDevelopmentBootstrap(context, {
      databaseUrl,
      email: adminCredentials.email,
      password: adminCredentials.password,
      authSecret,
      authBaseURL: controllerAuthBaseURL,
      agentDomain: "agents.oce.localhost",
      installationName,
    });
  }

  // A new Worker validates the saved App against the same issuer that enrolled it.
  const githubAppIssuerOptions = upstreamGit?.githubAppIssuerOptions;
  let request;
  const startApi = async (selectedDrivers) => {
    productionApp = await composeProduction(
      {
        mode: "production",
        host: "127.0.0.1",
        databaseUrl,
        authSecret,
        authBaseURL: controllerAuthBaseURL,
        nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
        drivers: selectedDrivers,
        gatewayApiKeyPath,
      },
      { githubAppIssuerOptions },
    );
    if (controllerPort !== undefined) {
      await productionApp.listen({ host: "127.0.0.1", port: controllerPort });
      controllerUrl = `http://127.0.0.1:${controllerPort}`;
    }
    request = await createAuthenticatedControllerRequest(
      productionApp,
      adminCredentials,
      controllerAuthBaseURL,
    );
  };
  await startApi(drivers);
  const events = [];
  const logWorkerEvent = createOpenShellWorkerLogEmitter(
    createOccLogger({ component: "openshell-test-worker", destination: "stderr" }),
  );
  const startWorker = async (diagnosticWorkerDrivers, convergenceTimeoutMs) => {
    workerPool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    worker = createControllerWorker({
      mode: "production",
      pool: workerPool,
      drivers: diagnosticWorkerDrivers,
      convergenceTimeoutMs,
      githubAppIssuerOptions,
      pollIntervalMs: 50,
      leaseDurationMs: 60_000,
      maxAttempts: 40,
      emit: (event) => {
        // The receipt time lets a failure diagnostic collapse repeated events into first/last.
        events.push({ ...event, observedAt: new Date().toISOString() });
        // Project classifications before the standalone logger. Keep preparation
        // and cleanup failures visible even if a later timeout interrupts diagnostic reads.
        logWorkerEvent(event);
      },
    });
    await worker.start();
  };
  // Stopping the real worker lets a phase stage durable state before any claim reads it.
  // Stop closes the worker's pool, so a restart uses a fresh one.
  const pauseWorker = async () => {
    await worker.stop();
    worker = undefined;
    workerPool = undefined;
  };
  const resumeWorker = async (convergenceTimeoutMs) => {
    // A new worker owns a new composition, including its process-local token registrations.
    const { diagnosticWorkerDrivers } = await loadWorkerDrivers();
    await startWorker(diagnosticWorkerDrivers, convergenceTimeoutMs);
  };
  await startWorker(initialWorkerDrivers.diagnosticWorkerDrivers);

  const createdNamespace = await request("POST", "/namespaces", {
    name: `openshell-${randomUUID()}`,
  });
  assert.equal(createdNamespace.status, 201, JSON.stringify(createdNamespace.error));
  const namespaceId = createdNamespace.data.id;
  placement = kubernetesNamespaceName(namespaceId);
  gatewayPlacement = kubernetesNamespaceName(namespaceId);

  await waitFor(`worker namespace creation for ${placement}`, async () => {
    try {
      return await resource("namespace", placement);
    } catch (error) {
      if (/NotFound|not found/i.test(error.stderr ?? error.message)) {
        return undefined;
      }
      throw error;
    }
  });
  await kubectl(
    "create",
    "rolebinding",
    "openclaw-production-controller",
    "--namespace",
    placement,
    `--clusterrole=${controller.tenantRole}`,
    `--serviceaccount=${platformNamespace}:${controller.account}`,
  );
  await waitFor(`worker namespace readiness for ${placement}`, async () => {
    const observed = await request("GET", `/namespaces/${namespaceId}`);
    assert.equal(observed.status, 200, JSON.stringify(observed.error));
    return observed.data.status === "ready" ? observed.data : undefined;
  });
  await waitForOpenShellGateway(placement);
  await assertGatewayBootstrapPolicies(placement);
  await assertRestrictedPodSecurity(placement);
  if (harnessId === "codex") {
    // Each test Namespace runs its own OpenShell gateway, so its address is known only now. An
    // operator configures the dedicated Agent Gateway's route to the gateway that exposes Codex
    // and restarts the worker; Compute then admits only that Pod selector, address, and port.
    const gatewayInstance = `openshell-${hash(placement, 10)}`;
    const gatewayService = await resource("service", gatewayInstance, placement);
    configuration.drivers.compute.configuration.network.providerHarness = {
      namespace: placement,
      podLabels: {
        "app.kubernetes.io/name": "openshell",
        "app.kubernetes.io/instance": gatewayInstance,
      },
      address: gatewayService.spec.clusterIP,
      port: 8080,
    };
    if (upstreamGit) {
      // The public registry names the Namespace assigned by OCC. Recompose both
      // callers from the same selection before creating the Agent and its Source.
      // Repository admission freezes Compute settings. The API and Worker must see the same resolved peer.
      apiConfiguration.drivers.compute.configuration.network.providerHarness =
        configuration.drivers.compute.configuration.network.providerHarness;
      const repo = await upstreamGit.repositoryConfiguration(namespaceId);
      for (const startup of [configuration, apiConfiguration]) {
        startup.backend.push(repo.backend);
        startup.repository = repo.repository;
        startup.repositoryNetworkPolicyCeiling = repo.repositoryNetworkPolicyCeiling;
      }
      await writeFile(startupPath, JSON.stringify(apiConfiguration), { mode: 0o600 });
      await productionApp.close();
      await startApi(await loadApiDrivers());
    }
    await writeFile(workerStartupPath, JSON.stringify(configuration), { mode: 0o600 });
    await pauseWorker();
    await resumeWorker();
  }
  if (keycloak !== undefined) {
    // The Gateway fetches the signing keys for the native policy scope checks.
    await allowGatewayIssuerEgress(placement, keycloak);
  }
  // Canonical credentials share the tenant namespace; runtime Pods retain no Secret API authority.
  await kubectl(
    "create",
    "rolebinding",
    "openshell-secret-api",
    "--namespace",
    gatewayPlacement,
    `--clusterrole=${controller.apiSecretRole}`,
    `--serviceaccount=${platformNamespace}:${controller.apiIdentity.account}`,
  );
  const modelSourceName = `openshell-model-${randomUUID()}`;
  let modelSourceInput;
  let modelSecretId;
  const templateUrls = [];
  if (privateModel) {
    templateUrls.push(privateModel.ipUrl, privateModel.untrustedUrl, privateModel.unreachableUrl);
  } else if (withUpstream && modelBaseUrl !== "https://api.openai.com/v1") {
    templateUrls.push(modelBaseUrl);
  }
  if (templateUrls.length > 0) {
    const template = await request("POST", "/connection-templates", {
      namespaceId,
      displayName: "Upstream test model",
      mode: "static",
      destinations: templateUrls.map((url) =>
        inferenceTemplateDestination(url, "openai-responses"),
      ),
    });
    assert.equal(template.status, 201, JSON.stringify(template.error));
    modelSourceInput = {
      type: "static",
      connectionTemplateId: template.data.id,
      config: {},
      secret: credential,
    };
  } else if (withTokenService) {
    modelSourceInput = {
      type: "static",
      config: { provider_preset: modelSourceType },
      secret: credential,
    };
  } else {
    const modelSecret = await request("POST", `/namespaces/${namespaceId}/secrets`, {
      name: modelSourceName,
      value: credential,
    });
    assert.equal(modelSecret.status, 201, JSON.stringify(modelSecret.error));
    assert.equal(JSON.stringify(modelSecret).includes(credential), false);
    modelSecretId = modelSecret.data.id;
    modelSourceInput = {
      type: modelSourceType,
      ...(openShellModelBaseUrl === undefined
        ? {}
        : { config: { authorized_base_url: openShellModelBaseUrl } }),
      secrets: { [modelSecretField]: modelSecret.data.ref },
    };
  }
  const modelSource = await request("POST", `/namespaces/${namespaceId}/credential-sources`, {
    name: withTokenService ? modelSourceName : `openshell-openai-${randomUUID()}`,
    ...modelSourceInput,
  });
  if (withTokenService) {
    assertModelCredentialResponse(modelSource, credential);
  }
  assert.equal(modelSource.status, 201, JSON.stringify(modelSource.error));
  assert.equal(modelSource.data.state, "ready");
  if (withTokenService) {
    assert.equal(modelSource.data.type, "static");
    assert.deepEqual(modelSource.data.config, modelSourceInput.config);
    if (modelSourceInput.connectionTemplateId) {
      assert.equal(modelSource.data.connectionTemplateId, modelSourceInput.connectionTemplateId);
    }
  } else {
    assert.deepEqual(modelSource.data.status, { state: "ready" });
    assert.equal(JSON.stringify(modelSource).includes(credential), false);
  }
  const observedSource = await request(
    "GET",
    `/namespaces/${namespaceId}/credential-sources/${modelSource.data.id}`,
  );
  if (withTokenService) {
    assertModelCredentialResponse(observedSource, credential);
  }
  assert.equal(observedSource.status, 200, JSON.stringify(observedSource.error));
  if (withTokenService) {
    assert.equal(observedSource.data.state, "ready");
    assert.deepEqual(observedSource.data, modelSource.data);
  } else {
    assert.deepEqual(observedSource.data.status, { state: "ready" });
  }
  let repositoryAccess;
  if (upstreamGit) {
    const client = await request("POST", "/credential-clients", {
      ...upstreamGit.client,
      namespaceId,
    });
    assert.equal(client.status, 201, "Could not register the disposable GitHub App Client.");
    repositoryAccess = { ...upstreamGit.repositoryAccess, githubAppClientId: client.data.id };
  }

  const nativeConfiguration =
    harnessId === "openclaw"
      ? nativeOpenClawConfiguration(
          workspaceGateway.nativeOptions.gatewayAuth,
          controllerPort === undefined
            ? []
            : [`http://127.0.0.1:${demoControlUiPort}`, `http://localhost:${demoControlUiPort}`],
        )
      : nativeCodexConfiguration(workspaceGateway.nativeOptions.gatewayAuth);
  if (privateModel && harnessId === "openclaw") {
    // Keep the shell tool directly visible to the controlled Responses server.
    nativeConfiguration.tools = { allow: ["exec"], codeMode: false, toolSearch: false };
  }
  if (controlUiOrigin !== undefined) {
    nativeConfiguration.gateway.controlUi = { enabled: true, allowedOrigins: [controlUiOrigin] };
  }
  const agentConfiguration = await request("POST", `/namespaces/${namespaceId}/configurations`, {
    kind: "agent",
    values: nativeConfiguration,
  });
  assert.equal(agentConfiguration.status, 201, JSON.stringify(agentConfiguration.error));
  const agent = await request("POST", `/namespaces/${namespaceId}/agents`, {
    name: `openshell-${randomUUID()}`,
    configurationId: agentConfiguration.data.id,
    executionMode: "dedicated",
    ...(gatewayManagedMode === undefined ? {} : { gatewayManagedMode }),
    harnessAuth: { method: "credential_source", sourceId: modelSource.data.id },
    // Console creation includes initial files. Keep this normal setup path in the
    // real Sandbox proof so credential-only fixtures cannot hide delivery gaps.
    ...(harnessId === "codex"
      ? { initialWorkspaceFiles: { "AGENTS.md": initialWorkspaceContent } }
      : {}),
    credentialSources: [{ sourceId: modelSource.data.id }],
    ...(repositoryAccess && { repositoryAccess }),
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.error));

  // Generate the durable transport Secret through the supported Agent API so
  // current Compute ownership metadata and control-plane placement are exercised.
  const runtimeCredentials = await request(
    "POST",
    `/namespaces/${namespaceId}/agents/${agent.data.id}/runtime-credentials`,
    {},
  );
  assert.equal(runtimeCredentials.status, 200, JSON.stringify(runtimeCredentials.error));
  assert.equal(runtimeCredentials.data.transportConfigured, true);
  const transport = await readAgentTransportCredentials(gatewayPlacement, agent.data.id);
  // Deployment admission and the worker both require the Agent principal to operate the
  // exact source; it receives no permission on the underlying Secret. The grant goes through
  // the Namespace IAM API so its credential_source policy support is part of the proof.
  const sourceRole = await request("POST", `/namespaces/${namespaceId}/iam/roles`, {
    name: "Exact model credential source operate",
    permissions: [{ action: "operate", resourceKind: "credential_source" }],
  });
  assert.equal(sourceRole.status, 201, JSON.stringify(sourceRole.error));
  const sourceBinding = await request("POST", `/namespaces/${namespaceId}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: agent.data.servicePrincipalId,
    roleId: sourceRole.data.id,
    resourceKind: "credential_source",
    resourceId: modelSource.data.id,
  });
  assert.equal(sourceBinding.status, 201, JSON.stringify(sourceBinding.error));
  const configureScratch = async (binding, additionalBindings = []) => {
    const bindings = binding === undefined ? [] : [binding, ...additionalBindings];
    configuration.drivers.compute.configuration.runtime.scratchVolumes = bindings;
    apiConfiguration.drivers.compute.configuration.runtime.scratchVolumes = bindings;
    await writeFile(startupPath, JSON.stringify(apiConfiguration), { mode: 0o600 });
    await writeFile(workerStartupPath, JSON.stringify(configuration), { mode: 0o600 });
    await productionApp.close();
    await startApi(await loadApiDrivers());
  };
  const createScratchBinding = async (agentId) => {
    const claimName = `scratch-${hash(agentId)}`;
    const claimPath = join(directory, `${claimName}.json`);
    await writeFile(
      claimPath,
      JSON.stringify({
        apiVersion: "v1",
        kind: "PersistentVolumeClaim",
        metadata: { name: claimName, namespace: placement },
        spec: {
          accessModes: ["ReadWriteOnce"],
          storageClassName: "local-path",
          resources: { requests: { storage: "1Gi" } },
        },
      }),
      { mode: 0o600 },
    );
    await kubectl("create", "-f", claimPath);
    const claim = await resource("persistentvolumeclaim", claimName, placement);
    return {
      namespaceId,
      agentId,
      namespace: placement,
      claimName,
      claimUid: claim.metadata.uid,
    };
  };
  let scratchBinding;
  if (withScratch) {
    // Even a real, tenant-owned PVC must not be admitted to an OpenShell-managed Harness.
    await pauseWorker();
    scratchBinding = await createScratchBinding(agent.data.id);
    await configureScratch(scratchBinding);
    const refused = await request(
      "POST",
      `/namespaces/${namespaceId}/agents/${agent.data.id}/deploy`,
    );
    // This is an operator configuration error. The API must not expose the
    // Driver's private configuration detail to the requesting Agent operator.
    assert.equal(refused.status, 500);
    assert.equal(refused.error?.code, "INTERNAL_ERROR");
    assert.deepEqual(scratchEffects, [], "refusal must not invoke Compute or OpenShell");
    assert.equal(
      (
        await observerPool.query(
          "SELECT count(*)::int AS count FROM occ.agent_revisions WHERE namespace_id = $1 AND agent_id = $2",
          [namespaceId, agent.data.id],
        )
      ).rows[0].count,
      0,
      "a refused claim must not admit a revision",
    );
    await configureScratch(undefined);
    await resumeWorker();
  }
  const agentPath = `/namespaces/${namespaceId}/agents/${agent.data.id}`;
  let deployed;
  if (platform) {
    await platform.prepare(gatewayPlacement, agent.data);
    const draft = [...platform.ids].reverse();
    const selected = await request("PATCH", agentPath, { platformDrivers: draft });
    assert.equal(selected.status, 200, JSON.stringify(selected.error));
    // Guard the reviewed draft order. Installation order applies only after admission.
    const intent = {
      key: randomUUID(),
      expectedConfigurationId: agentConfiguration.data.id,
      expectedGeneration: agentConfiguration.data.generation,
    };
    const first = agentPath + "/deploy-first";
    for (const stale of [intent, { ...intent, expectedPlatformDrivers: platform.ids }]) {
      const refused = await request("POST", first, stale);
      assert.equal(refused.status, 409, JSON.stringify(refused.error));
    }
    const receipt = await request("POST", first, { ...intent, expectedPlatformDrivers: draft });
    assert.equal(receipt.status, 202, JSON.stringify(receipt.error));
    const lookup = `${first}/${intent.key}/${intent.expectedConfigurationId}/${intent.expectedGeneration}`;
    const missed = await request("GET", lookup);
    assert.equal(missed.status, 200);
    assert.equal(missed.data, null);
    const recovered = await request(
      "GET",
      lookup + "?expectedPlatformDrivers=" + encodeURIComponent(JSON.stringify(draft)),
    );
    assert.equal(recovered.status, 200, JSON.stringify(recovered.error));
    assert.deepEqual(recovered.data, receipt.data);
    // A guarded replay returns the existing receipt. Neither recovery nor
    // replay can record a second successful authorization for the mutation.
    const replay = await request("POST", first, { ...intent, expectedPlatformDrivers: draft });
    assert.equal(replay.status, 202, JSON.stringify(replay.error));
    assert.deepEqual(replay.data, receipt.data);
    deployed = await request("GET", agentPath + "/revisions/" + receipt.data.revisionId);
    assert.equal(deployed.status, 200, JSON.stringify(deployed.error));
  } else {
    deployed = await request(
      "POST",
      agentPath + "/deploy",
      privateModel ? privateModelDeployment(privateModel.ipUrl) : undefined,
    );
    assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  }
  if (upstreamGit) {
    // These projections are selected by the two integrations, never by a Source caller.
    const projections = await new PostgresPlatformState(observerPool).read(async (view) => {
      const revision = await view.revisions.findRevision(
        namespaceId,
        agent.data.id,
        deployed.data.id,
      );
      return revision?.credentialDeployment?.bindings
        .map(({ consumer, projection }) => [consumer.kind, projection.environment])
        .sort();
    });
    assert.deepEqual(projections, [
      ["model", "OPENAI_API_KEY"],
      ["repository", "GITHUB_TOKEN"],
    ]);
  }
  assert.equal(deployed.data.harness.mode, "dedicated");
  assert.equal(deployed.data.harness.id, harnessId);
  if (harnessId === "codex") {
    assert.equal(
      deployed.data.configuration.plugins.entries.codex.config.appServer.sandbox,
      "read-only",
      "OpenShell must own isolation for both API-key and PAT sources.",
    );
  } else {
    assert.equal(
      deployed.data.configuration.plugins?.entries?.codex,
      undefined,
      "OpenShell must not inject Codex configuration into a native OpenClaw revision.",
    );
  }

  assert.deepEqual(deployed.data.harnessAuth, agent.data.harnessAuth);
  try {
    await waitForOpenShellRevisionActivation(waitFor, {
      request,
      agentPath: `/namespaces/${namespaceId}/agents/${agent.data.id}`,
      revisionId: deployed.data.id,
      workerEvents: events,
    });
  } catch (error) {
    const readinessRefused =
      error instanceof OpenShellDeploymentFailedError &&
      (error.code === "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE" ||
        error.code === "RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE");
    const secrets = failureSecrets([
      process.env,
      {
        APP_SERVER_TOKEN: transport.appServerToken,
        GATEWAY_API_KEY: workspaceGateway.apiKey,
      },
    ]);
    await rethrowOpenShellFailure(
      error,
      async () => {
        await writeWorkerCompletionDiagnostics({
          pool: observerPool,
          events,
          namespaceId,
          agentId: agent.data.id,
          revisionId: deployed.data.id,
        });
        // These refusals already identify the failing readiness check. No Pod log read is needed.
        if (readinessRefused) {
          return;
        }
        // Preserve the provider's startup error before the fixture deletes its Pods. A revision
        // timeout alone hides failures in Landlock, credential delivery, and the model probe.
        const startupDiagnostic = async () => {
          for (const namespace of new Set([placement, gatewayPlacement])) {
            try {
              for (const pod of await diagnosticResources("pods", namespace)) {
                for (const container of pod.spec.containers) {
                  if (!["agent", "gateway", "supervisor"].includes(container.name)) {
                    continue;
                  }
                  const logs = await diagnosticKubectl(
                    "logs",
                    pod.metadata.name,
                    "--namespace",
                    namespace,
                    "--container",
                    container.name,
                    "--tail=80",
                  ).catch(() => "Pod logs unavailable");
                  const lines = maskPrivateKeyLines(logs.split("\n"))
                    .filter((line) => /error|fail|denied|refus|startup|NET:/iu.test(line))
                    .slice(-12);
                  for (const line of lines) {
                    if (diagnosticDeadlinePassed()) {
                      return false;
                    }
                    process.stderr.write(
                      `OpenShell startup ${pod.metadata.name}/${container.name}: ${redactLogLine(line, secrets, 800)}\n`,
                    );
                  }
                }
              }
            } catch {
              if (diagnosticDeadlinePassed()) {
                return false;
              }
              process.stderr.write("OpenShell startup Pod diagnostics unavailable\n");
            }
          }
          return false;
        };
        await startupDiagnostic();
      },
      {
        secrets,
        provisioningFailure: readinessRefused
          ? undefined
          : createSandboxDriver.provisioningFailures.get(deployed.data.id),
      },
    );
  }

  await assertWorkerCompleted({
    description: `worker completion for ${deployed.data.id}`,
    events,
    pool: observerPool,
    namespaceId,
    agentId: agent.data.id,
    revisionId: deployed.data.id,
  });

  if (platform) {
    // Activation follows the mutation on the audit delivery queue.
    const session = await request("GET", "/api/auth/session");
    assert.equal(session.status, 200);
    const audit = await waitFor("guarded deployment audit", async () => {
      const { rows } = await observerPool.query(
        `SELECT e.actor_id,e.namespace_id,e.resource_kind,e.details,i.subject
         FROM occ.audit_events e JOIN occ.iam_identities i ON i.id=e.actor_id
         WHERE e.action='openclaw.agents.deploy' AND e.kind='mutation'
           AND e.outcome='success' AND e.resource_id=$1`,
        [deployed.data.id],
      );
      return rows.length ? rows : undefined;
    });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].namespace_id, namespaceId);
    assert.equal(audit[0].resource_kind, "agent_revision");
    assert.equal(audit[0].subject, session.data.user.id);
    assert.equal(audit[0].details.iamEvidence.identityId, audit[0].actor_id);
    assert.deepEqual(audit[0].details.platformDrivers, platform.ids);
    assert.ok(!/manifestPath|BROKER_IP|test-issued-/.test(JSON.stringify(audit)));
  }
  const harnessNamespace = managedHarnessNamespace(placement);
  const sandbox = await waitForManagedSandbox(placement, deployed.data.agentId);
  if (harnessId === "codex") {
    const initialFilePath = `/namespaces/${namespaceId}/agents/${agent.data.id}/workspace/files/AGENTS.md`;
    const initialFile = await request("GET", initialFilePath);
    if (initialFile.status !== 200) {
      const secrets = failureSecrets([
        process.env,
        {
          APP_SERVER_TOKEN: transport.appServerToken,
          GATEWAY_API_KEY: workspaceGateway.apiKey,
        },
      ]);
      const detail = await withinDiagnosticDeadline(
        () =>
          workspaceReadFailureDiagnostic({
            request,
            path: initialFilePath,
            agentId: agent.data.id,
            gatewayPlacement,
            secrets,
          }),
        {
          timedOut: `\nWorkspace read diagnostic timed out after ${diagnosticDeadlineMs / 1_000} s`,
        },
      );
      assert.fail(
        `The first Workspace read answered ${initialFile.status} ${JSON.stringify(initialFile.error)}${detail}`,
      );
    }
    assert.equal(initialFile.data.content, initialWorkspaceContent);
  }
  const harnessPod = await waitForManagedHarnessPod(harnessNamespace, deployed.data);
  process.stderr.write(
    "OpenShell integration: provider Harness ready; checking ownership and mounts.\n",
  );
  assertManagedHarnessBinding(harnessNamespace, deployed.data, sandbox, harnessPod);
  const harnessContainer = harnessPod.spec.containers.find(({ name }) => name === "agent");
  assert.ok(harnessContainer, "the OpenShell Sandbox must provide its Agent container.");
  const workspaceMount = harnessContainer.volumeMounts.find(
    ({ mountPath }) => mountPath === "/sandbox",
  );
  assert.ok(workspaceMount && !workspaceMount.readOnly);
  const workspaceName = harnessPod.spec.volumes.find(({ name }) => name === workspaceMount.name)
    ?.persistentVolumeClaim?.claimName;
  assert.ok(workspaceName, "OpenShell must supply the managed workspace claim");
  const workspaceClaim = await resource("persistentvolumeclaim", workspaceName, harnessNamespace);
  assert.equal(workspaceClaim.status.phase, "Bound");
  assert.equal(
    harnessContainer.volumeMounts.some(({ mountPath }) => mountPath === "/sandbox/scratch"),
    false,
  );
  if (scratchBinding !== undefined) {
    const claim = await resource("persistentvolumeclaim", scratchBinding.claimName, placement);
    assert.equal(claim.metadata.uid, scratchBinding.claimUid);
    assert.equal(
      claim.spec.volumeName,
      undefined,
      "the managed Agent must not consume the refused claim",
    );
  }

  const budget = configuration.drivers.sandbox.configuration.kubernetes.agentResources;
  assert.deepEqual(
    harnessContainer.resources,
    {
      requests: { ...budget.requests, "ephemeral-storage": "256Mi" },
      limits: { ...budget.limits, "ephemeral-storage": "1Gi" },
    },
    "the managed Harness must retain its configured budget during worker bootstrap",
  );
  if (harnessId === "codex") {
    // Codex initializes its state below the provider-owned workspace.
    await kubectl(
      "exec",
      "--namespace",
      harnessNamespace,
      harnessPod.metadata.name,
      "--container",
      "agent",
      "--",
      "test",
      "-w",
      "/sandbox/oce/workspace",
    );
    assertNoProjectedAgentIdentity(harnessPod);
    assertApprovedOpenShellPrivileges(harnessPod);
  } else {
    assertNoProjectedAgentIdentity(harnessPod);
    assertApprovedOpenShellPrivileges(harnessPod);
    const environment = harnessContainer.env ?? [];
    const nodeState = environment.find(({ name }) => name === "OPENCLAW_NODE_STATE_DIR")?.value;
    assert.match(nodeState ?? "", /^\/sandbox\/oce\/[a-z0-9/-]+\/state$/u);
    for (const name of ["APP_SERVER_TOKEN", "OPENCLAW_NODE_SETUP_CODE"]) {
      assert.equal(
        environment.some((entry) => entry.name === name),
        false,
        `native enrollment must use the provider's setup-envelope file without ${name}`,
      );
    }
    // Enrollment still uses the provider's setup file. This separate verifier
    // authenticates held startup failures without delivering the transport token.
    assert.deepEqual(
      environment.filter(({ name }) => name === "APP_TOKEN_SHA"),
      [
        {
          name: "APP_TOKEN_SHA",
          value: createHash("sha256").update(transport.appServerToken).digest("hex"),
        },
      ],
      "the native failure endpoint must receive exactly its literal transport verifier",
    );
    await kubectl(
      "exec",
      harnessPod.metadata.name,
      "-n",
      harnessNamespace,
      "-c",
      "agent",
      "--",
      "test",
      "-w",
      nodeState,
    );
    const relayName = `allow-gateway-workspace-node-${hash(agent.data.id, 12)}`;
    // The bundled OpenShell runtime connects through Envoy. Compute must not
    // also authorize a direct connection from the supervisor to the Gateway.
    assert.equal(
      await fixture.maybeResource("networkpolicy", relayName, gatewayPlacement),
      undefined,
    );
    const ingress = await resource("networkpolicy", "allow-gateway-ingress", gatewayPlacement);
    const { envoyNamespace, gatewayNamespace, gatewayName } = workspaceGateway.routing;
    assert.deepEqual(
      ingress.spec.ingress.flatMap(({ from }) => from),
      [
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": envoyNamespace } },
          podSelector: {
            matchLabels: {
              "gateway.envoyproxy.io/owning-gateway-namespace": gatewayNamespace,
              "gateway.envoyproxy.io/owning-gateway-name": gatewayName,
            },
          },
        },
      ],
    );
  }
  process.stderr.write(
    "OpenShell integration: approved mounts and privileges verified; checking secret exposure.\n",
  );
  await assertNoSecretBytes(gatewayPlacement, [credential, transport.appServerToken]);
  await assertNoSecretBytes(harnessNamespace, [credential, transport.appServerToken]);
  await assertModelKeyIsPlaceholderOnly(
    harnessNamespace,
    harnessPod,
    credential,
    privateModel ? "OPENAI_API_KEY" : modelCredentialVariable,
  );
  process.stderr.write(
    "OpenShell integration: secret exposure checks passed; verifying gateway routing.\n",
  );

  const agentServiceName = openShellAgentName(agent.data.id);
  const gatewayPods = (await resources("pods", gatewayPlacement)).filter(
    (pod) =>
      pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
      pod.metadata.labels?.["openclaw.dev/agent"] === agent.data.id,
  );
  assert.equal(gatewayPods.length, 1, "the Compute-owned Agent gateway must still be separate.");
  if (harnessId === "codex") {
    const agentService = await resource("service", agentServiceName, placement);
    // OpenShell owns the Codex endpoint, so Compute parks the native Agent Service on a selector
    // that matches no Pod; the Agent Gateway can reach Codex only through the OpenShell route.
    assert.deepEqual(agentService.spec.selector, {
      "app.kubernetes.io/name": `${agentServiceName}-inactive`,
      "openclaw.dev/agent": agent.data.id,
      "openclaw.dev/namespace": namespaceId,
      "openclaw.dev/network-profile": "provider-fenced-v1",
      "openclaw.dev/revision": deployed.data.id,
      "openclaw.dev/workload-role": "agent",
    });
    const selected = (await resources("pods", placement)).filter((pod) =>
      Object.entries(agentService.spec.selector).every(
        ([key, value]) => pod.metadata.labels?.[key] === value,
      ),
    );
    assert.deepEqual(selected, [], "the parked Agent Service must not select the Harness Pod.");
  }
  const providerSandboxName = sandbox.metadata.labels["openshell.ai/sandbox-name"];
  assert.ok(providerSandboxName);
  const harnessServiceUrl = async () => {
    const gateway = createSandboxDriver.gatewayClientForNamespace(placement);
    const service = await gateway.getService(
      placement,
      providerSandboxName,
      "",
      AbortSignal.timeout(10_000),
    );
    assert.ok(service, "The provisioned Codex Harness must have an OpenShell service.");
    return service.url;
  };
  return {
    request: (...args) => request(...args),
    placement,
    namespaceId,
    agent: agent.data,
    agentPath: `/namespaces/${namespaceId}/agents/${agent.data.id}`,
    revision: deployed.data,
    harnessNamespace,
    providerSandboxName,
    privateModel,
    async requestWithKey(key, method, url, payload) {
      const response = await productionApp.inject({
        method,
        url,
        headers: { "x-api-key": key, host: new URL(controllerAuthBaseURL).host },
        ...(payload === undefined ? {} : { payload }),
      });
      return {
        status: response.statusCode,
        ...(response.body.length === 0 ? {} : response.json()),
      };
    },
    workspaceClaim,
    harnessPod,
    sandbox,
    gatewayPlacement,
    gatewayPod: gatewayPods[0],
    harnessServiceUrl: harnessId === "codex" ? await harnessServiceUrl() : undefined,
    appServerToken: transport.appServerToken,
    ...(modelSecretId === undefined ? {} : { modelSecretId }),
    installationSecretNamespace,
    vaultCustody: vaultConfigurationFile !== undefined,
    sourceRoleId: sourceRole.data.id,
    controllerUrl,
    // This is the existing authenticated Envoy route, including the host TLS relay.
    gatewayAdminUrl: `wss://${workspaceGatewayHostname(workspaceGateway)}:${workspaceGateway.routing.endpointPort}/namespaces/${namespaceId}/agents/${agent.data.id}`,
    gatewayApiKeySecretName: workspaceGateway.apiKeySecretName,
    async consoleAdministratorTransport() {
      const { betterAuthIssuer } = await import("../../apps/controller/src/auth/configuration.ts");
      const state = new PostgresPlatformState(observerPool);
      const installation = await state.loadInstallation();
      assert.ok(installation);
      const session = await request("GET", "/api/auth/session");
      assert.equal(session.status, 200);
      assert.ok(session.data?.authenticated);
      const iam = await state.loadNativeIAMState(installation.id);
      const principal = iam.identities.find(
        (identity) =>
          identity.kind === "principal" &&
          identity.issuer === betterAuthIssuer(installation.id) &&
          identity.subject === session.data.user.id,
      );
      assert.ok(principal, "the signed-in Console administrator must have an IAM Principal");
      const transport = await drivers.computeDriver.getGatewayBrowserRequest(
        deployed.data,
        { installationId: installation.id, principalId: principal.id, mode: "admin" },
        AbortSignal.timeout(15_000),
      );
      assert.ok(transport, "Compute must publish the delegated administrator route");
      return transport;
    },
    platformNamespace,
    credentials: adminCredentials,
    ...(upstreamGit === undefined ? {} : { upstreamGit }),
    ...(untrustedTls === undefined ? {} : { untrustedTls }),
    ...(keycloak === undefined ? {} : { keycloak }),
    gatewayClient: (auth) => createSandboxDriver.gatewayClientForNamespace(placement, auth),
    restartGatewayForward: () => createSandboxDriver.restartGatewayForward(placement),
    observerPool,
    pauseWorker,
    resumeWorker,
    replacementNode,
    workerEvents: events,
    provisioningFailure: (revisionId) => createSandboxDriver.provisioningFailures.get(revisionId),
    diagnoseAgentRevision: (agentId, revisionId) =>
      writeWorkerCompletionDiagnostics({
        pool: observerPool,
        events,
        namespaceId,
        agentId,
        revisionId,
      }),
    diagnoseRevision: (revisionId) =>
      writeWorkerCompletionDiagnostics({
        pool: observerPool,
        events,
        namespaceId,
        agentId: agent.data.id,
        revisionId,
      }),
  };
}

// OpenShell excludes Pod, Service and node addresses even for the exact model host.
// Give each DNS override its own peer on the private k3d network. It forwards raw
// TCP to one fixture Pod only, without publishing a host port or terminating TLS.
async function exposeModelUpstream(context, namespace, pod, targetPort) {
  const image = process.env.OCC_DOCKER_RUNTIME_IMAGE;
  assertDockerImageId(image, "OCC_DOCKER_RUNTIME_IMAGE");
  assert.match(kubernetesContext, /^k3d-[a-z0-9-]+$/u);
  await kubectl(
    "expose",
    `pod/${pod}`,
    "--namespace",
    namespace,
    "--type=NodePort",
    `--port=${modelPort}`,
    `--target-port=${targetPort}`,
  );
  await kubectl(
    "wait",
    "--namespace",
    namespace,
    "--for=condition=Ready",
    `pod/${pod}`,
    "--timeout=180s",
  );
  const service = await resource("service", pod, namespace);
  const { nodePort } = service.spec.ports[0];
  assert.ok(Number.isInteger(nodePort) && nodePort > 0);
  const relayName = `oce-${pod}-${randomUUID()}`;
  const program = `
    const net = require("node:net");
    net.createServer((client) => {
      const upstream = net.connect(${nodePort}, "${kubernetesContext}-server-0");
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.pipe(upstream).pipe(client);
    }).listen(${modelPort}, "0.0.0.0", () => console.log("listening"));
  `;
  await startWorkspaceGatewayRelayContainer(context, {
    containerEngine: process.env.OCC_DOCKER_BIN ?? "docker",
    relayName,
    runArguments: [
      "--pull=never",
      "--network",
      kubernetesContext,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--entrypoint",
      "node",
      image,
      "-e",
      program,
    ],
  });
  await waitForDockerLog(relayName, /^listening$/mu);
  const { stdout } = await runDocker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    relayName,
  ]);
  const address = stdout.trim();
  assert.ok(isIPv4(address), "The model upstream needs a private k3d address.");
  return address;
}

const untrustedCaName = "OCE untrusted upstream CA";

/**
 * Starts an HTTPS service whose certificate chains only to a fresh private CA that nothing in
 * the cluster trusts. The certificate also names the model host and the service listens on the
 * model port, so the model route can be pointed at it through cluster DNS. The service logs one
 * JSON line per TLS failure, completed handshake, or request, with the TLS server name and no
 * header values, so a route that refuses the upstream shows a failed handshake and no request.
 */
async function startUntrustedTlsObserver(context) {
  const namespace = `oce-untrusted-tls-${hash(randomUUID())}`;
  const host = `untrusted-tls.${namespace}.svc.cluster.local`;
  await kubectl("create", "namespace", namespace);
  context.after(() =>
    kubectl("delete", "namespace", namespace, "--ignore-not-found=true", "--wait=false"),
  );
  const directory = await mkdtemp(join(tmpdir(), "openshell-untrusted-tls-"));
  let certificate;
  let key;
  try {
    await issueServingCertificate(directory, host, {
      alternateHosts: [modelEndpoint.hostname],
      caName: untrustedCaName,
    });
    certificate = await readFile(join(directory, "tls.crt"), "utf8");
    key = await readFile(join(directory, "tls.key"), "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const program = [
    'const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");',
    'const server = require("node:https").createServer(',
    "  { cert: process.env.OBSERVER_CERT, key: process.env.OBSERVER_KEY },",
    "  (request, response) => {",
    "    emit({",
    '      event: "request",',
    "      path: request.url,",
    "      authorization: request.headers.authorization !== undefined,",
    "    });",
    "    response.statusCode = 204;",
    "    response.end();",
    "  },",
    ");",
    'server.on("tlsClientError", (error, socket) =>',
    '  emit({ event: "tls-error", servername: socket.servername ?? null, code: error.code ?? null }));',
    'server.on("secureConnection", (socket) =>',
    '  emit({ event: "tls-established", servername: socket.servername ?? null }));',
    'server.listen(8443, "0.0.0.0");',
  ].join("\n");
  await kubectl(
    "run",
    "untrusted-tls",
    "--namespace",
    namespace,
    `--image=${gatewayImage}`,
    "--image-pull-policy=IfNotPresent",
    "--restart=Never",
    "--labels=app=untrusted-tls",
    "--port=8443",
    `--env=OBSERVER_CERT=${certificate}`,
    `--env=OBSERVER_KEY=${key}`,
    "--command",
    "--",
    "node",
    "-e",
    program,
  );
  return {
    namespace,
    address: await exposeModelUpstream(context, namespace, "untrusted-tls", 8443),
    events: async () =>
      (await kubectl("logs", "pod/untrusted-tls", "--namespace", namespace))
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line)),
  };
}

// A redeploy rolls the Agent Gateway Deployment, so later turns use the Pod running now.
async function currentGatewayPod(topology, agentId = topology.agent.id) {
  return await waitFor("one running Agent Gateway Pod", async () => {
    const pods = (await resources("pods", topology.gatewayPlacement)).filter(
      (pod) =>
        pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
        pod.metadata.labels?.["openclaw.dev/agent"] === agentId &&
        pod.metadata.deletionTimestamp === undefined &&
        pod.status?.phase === "Running",
    );
    return pods.length === 1 ? pods[0].metadata.name : undefined;
  });
}

/** Admits the Namespace gateway's Pods, and nothing else in the Namespace, to the issuer. */
async function allowGatewayIssuerEgress(placement, keycloak) {
  const directory = await mkdtemp(join(tmpdir(), "openshell-issuer-egress-"));
  const path = join(directory, "networkpolicy.json");
  try {
    await writeFile(
      path,
      JSON.stringify({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "allow-openshell-gateway-issuer", namespace: placement },
        spec: {
          podSelector: {
            matchLabels: {
              "app.kubernetes.io/name": "openshell",
              "app.kubernetes.io/instance": `openshell-${hash(placement, 10)}`,
            },
          },
          policyTypes: ["Egress"],
          egress: [
            {
              to: [
                {
                  namespaceSelector: {
                    matchLabels: { "kubernetes.io/metadata.name": keycloak.namespace },
                  },
                },
              ],
              ports: [{ protocol: "TCP", port: keycloak.port }],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    await kubectl("apply", "--namespace", placement, "-f", path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Reports why another Agent's revision did not activate, before the fixture removes it. */
async function stopOpenShellTestAgent(topology, { path, agent }) {
  const stopped = await topology.request("POST", `${path}/stop`);
  assert.equal(stopped.status, 202, JSON.stringify(stopped.error));
  await waitFor(
    "Agent stop and Harness Pod removal",
    async () => {
      const current = await topology.request("GET", path);
      assert.equal(current.status, 200, JSON.stringify(current.error));
      if (current.data.activeRevisionId !== undefined) {
        return undefined;
      }
      const pods = await resources("pods", topology.harnessNamespace);
      return (
        !pods.some(({ metadata }) => metadata.labels?.["openclaw.dev/agent"] === agent.id) ||
        undefined
      );
    },
    180_000,
  );
  // Stopping the Harness must leave its OpenShell-owned Sandbox and workspace in place.
  assert.equal(
    (await waitForManagedSandbox(topology.placement, agent.id)).metadata.uid,
    topology.sandbox.metadata.uid,
  );
  assert.equal(
    (
      await resource(
        "persistentvolumeclaim",
        topology.workspaceClaim.metadata.name,
        topology.harnessNamespace,
      )
    ).metadata.uid,
    topology.workspaceClaim.metadata.uid,
  );
}

/** Deploy a second Agent through the same API and exact Source grant as the first. */
async function deployAdditionalCredentialAgent(topology, sourceId) {
  const { request, namespaceId } = topology;
  const created = await request("POST", `/namespaces/${namespaceId}/agents`, {
    name: `openshell-second-${randomUUID()}`,
    configurationId: topology.agent.configurationId,
    executionMode: "dedicated",
    harnessAuth: { method: "credential_source", sourceId },
    credentialSources: [{ sourceId }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.error));
  const path = `/namespaces/${namespaceId}/agents/${created.data.id}`;
  const runtimeCredentials = await request("POST", `${path}/runtime-credentials`, {});
  assert.equal(runtimeCredentials.status, 200, JSON.stringify(runtimeCredentials.error));
  const binding = await request("POST", `/namespaces/${namespaceId}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: created.data.servicePrincipalId,
    roleId: topology.sourceRoleId,
    resourceKind: "credential_source",
    resourceId: sourceId,
  });
  assert.equal(binding.status, 201, JSON.stringify(binding.error));
  const deployed = await request("POST", `${path}/deploy`);
  assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  await waitForOpenShellRevisionActivation(waitFor, {
    request,
    agentPath: path,
    revisionId: deployed.data.id,
    workerEvents: topology.workerEvents,
  });
  return { agent: created.data, path, revision: deployed.data };
}

/** Remove an Agent through the API before retiring its shared Source. */
async function removeCredentialTestAgent(topology, agent, sandbox = topology.sandbox) {
  const pod = await waitForManagedHarnessPod(topology.harnessNamespace, agent.revision);
  const workspaceClaim = await fixture.requireManagedWorkspaceClaim(topology.harnessNamespace, pod);
  await stopOpenShellTestAgent({ ...topology, sandbox, workspaceClaim }, agent);
  const deleted = await topology.request("DELETE", agent.path);
  assert.equal(deleted.status, 202, JSON.stringify(deleted.error));
  await waitFor(
    "credential test Agent removal",
    async () => {
      const observed = await topology.request("GET", agent.path);
      assert.ok([200, 404].includes(observed.status), JSON.stringify(observed.error));
      return observed.status === 404 ? true : undefined;
    },
    180_000,
  );
}

// Bounds the Harness file stream; the workspace holds session files, not bulk data.
const HARNESS_FILE_STREAM_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Streams every regular file under the given Harness paths out of the Pod. The scan runs in
 * the test, so nothing derived from a credential enters the Pod. Each file is framed by a
 * JSON line with its path and size.
 */
async function readHarnessFiles(namespace, pod, roots) {
  const script = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const walk = (entry) => {",
    "  let stat;",
    "  try { stat = fs.lstatSync(entry); } catch { return; }",
    "  if (stat.isDirectory()) {",
    "    for (const child of fs.readdirSync(entry)) walk(path.join(entry, child));",
    "  } else if (stat.isFile()) {",
    "    let content;",
    "    try { content = fs.readFileSync(entry); } catch { return; }",
    '    process.stdout.write(JSON.stringify({ path: entry, size: content.length }) + "\\n");',
    "    process.stdout.write(content);",
    "  }",
    "};",
    "for (const root of JSON.parse(process.argv[1])) walk(root);",
  ].join("\n");
  const { stdout } = await executeFile(
    "kubectl",
    [
      "--kubeconfig",
      kubeconfigPath,
      "--context",
      kubernetesContext,
      "exec",
      pod.metadata.name,
      "--namespace",
      namespace,
      "--container",
      "agent",
      "--",
      "node",
      "-e",
      script,
      JSON.stringify(roots),
    ],
    { encoding: "buffer", maxBuffer: HARNESS_FILE_STREAM_MAX_BYTES },
  );
  const files = [];
  for (let offset = 0; offset < stdout.length;) {
    const end = stdout.indexOf(0x0a, offset);
    assert.ok(end > offset, "the Harness file stream must frame every file");
    const { path, size } = JSON.parse(stdout.subarray(offset, end).toString("utf8"));
    files.push({ path, content: stdout.subarray(end + 1, end + 1 + size) });
    offset = end + 1 + size;
  }
  return files;
}

/**
 * After the model and tool turns, checks the Agent-visible material and the operator-facing
 * records for the upstream credentials and the OpenShell placeholders:
 * - no Pod of the Agent mounts or references the source's stored OCC Secret;
 * - the Pod specs, the Agent- and revision-owned Secrets and the workspace files hold no
 *   upstream credential; the stored OCC Secrets are excluded, since they hold it by design;
 * - deployment diagnostics, runtime status, runtime logs and audit events hold neither an
 *   upstream credential nor a placeholder, which is itself a usable capability.
 */
async function assertAgentVisibleMaterialExcludesCredentials(topology, additionalCredentials = []) {
  const { request, namespaceId, harnessNamespace, gatewayPlacement, observerPool } = topology;
  const agentId = topology.agent.id;
  const credentials = [
    modelCredential,
    ...additionalCredentials,
    ...(topology.keycloak === undefined ? [] : [topology.keycloak.clientSecret]),
  ];
  const placeholderPrefix = "openshell:resolve:";
  const holdsCredential = (text) => credentials.some((credential) => text.includes(credential));
  const namespaces = [harnessNamespace, gatewayPlacement];
  const listed = async (kind) =>
    (await Promise.all(namespaces.map((namespace) => resources(kind, namespace)))).flat();

  // The stored OCC Secret holds the model key by design; no Pod of the Agent may mount it,
  // take an environment value from it, or name it at all.
  const secrets = await listed("secrets");
  const stored = secrets.filter(({ metadata }) => metadata.labels?.["openclaw.dev/secret"]);
  const custodyNames = new Set(stored.map(({ metadata }) => metadata.name));
  if (topology.installationSecretNamespace !== undefined) {
    // TokenService keeps model material outside workload placement. Inspect only the
    // storage metadata and require a positive control for this Namespace and Source.
    assert.ok(!namespaces.includes(topology.installationSecretNamespace));
    const metadata = await kubectl(
      "get",
      "secrets",
      "--namespace",
      topology.installationSecretNamespace,
      "-o",
      'go-template={{range .items}}{{.metadata.name}}{{"\\t"}}{{index .metadata.annotations "openclaw.dev/private-secret-id"}}{{"\\n"}}{{end}}',
    );
    const modelSourceId = topology.agent.harnessAuth.sourceId;
    const modelCustody = metadata
      .trim()
      .split("\n")
      .filter((entry) => {
        const [name, annotation] = entry.split("\t");
        if (!annotation || annotation === "<no value>") {
          return false;
        }
        custodyNames.add(name);
        // The private store also contains its plain-text identity marker. Only Source
        // registrations carry a structured TokenService address.
        if (!annotation.startsWith('["token_service",')) {
          return false;
        }
        const [, , kind, owner, id] = JSON.parse(annotation);
        return kind === "credential_source" && owner === namespaceId && id === modelSourceId;
      });
    if (topology.vaultCustody) {
      assert.equal(
        modelCustody.length,
        0,
        "Vault custody must not create a Kubernetes private Source Secret",
      );
    } else {
      assert.equal(
        modelCustody.length,
        1,
        "TokenService must hold the model Source in private storage.",
      );
    }
  } else {
    const modelSecret = stored.filter(
      ({ metadata }) => metadata.labels["openclaw.dev/secret"] === topology.modelSecretId,
    );
    assert.equal(modelSecret.length, 1, "the model source's stored OCC Secret must be found");
  }
  const current = await request("GET", `/namespaces/${namespaceId}/agents/${agentId}`);
  assert.equal(current.status, 200, JSON.stringify(current.error));
  const revisionId = current.data.activeRevisionId;
  const harnessPod = await waitForManagedHarnessPod(topology.harnessNamespace, {
    id: revisionId,
    agentId,
  });
  const agentPods = (await listed("pods")).filter(
    ({ metadata }) => metadata.labels?.["openclaw.dev/agent"] === agentId,
  );
  assert.ok(
    agentPods.some(({ metadata }) => metadata.uid === harnessPod.metadata.uid),
    "the scan must include the running Harness Pod",
  );
  for (const pod of agentPods) {
    const spec = JSON.stringify(pod.spec);
    for (const custodyName of custodyNames) {
      assert.equal(
        spec.includes(custodyName),
        false,
        `Pod ${pod.metadata.name} must not mount or reference a stored OCC Secret`,
      );
    }
    assert.equal(holdsCredential(JSON.stringify(pod)), false, "no Pod may hold a credential");
  }

  // Every other Secret in the Agent's namespaces, including the Agent-owned transport Secret
  // and revision-owned Secrets, must hold no upstream credential. Helm release records are
  // OpenShell's installation, compressed, and owned by no Agent.
  const transportName = `openclaw-agent-transport-${hash(agentId)}`;
  const scanned = secrets.filter(
    ({ metadata }) =>
      (topology.installationSecretNamespace !== undefined ||
        metadata.labels?.["openclaw.dev/secret"] === undefined) &&
      metadata.labels?.owner !== "helm",
  );
  assert.ok(
    scanned.some(({ metadata }) => metadata.name === transportName),
    "the scan must include the Agent's transport Secret",
  );
  for (const secret of scanned) {
    const decoded = Object.values(secret.data ?? {})
      .map((value) => Buffer.from(value, "base64").toString("utf8"))
      .join("\n");
    assert.equal(
      holdsCredential(decoded) || holdsCredential(JSON.stringify(secret.metadata)),
      false,
      `Secret ${secret.metadata.name} must not hold an upstream credential`,
    );
  }

  // The turns above wrote Codex sessions to the workspace PVC; the PVC holds no credential.
  const container = harnessPod.spec.containers.find(({ name }) => name === "agent");
  const claims = new Set(
    (harnessPod.spec.volumes ?? [])
      .filter(({ persistentVolumeClaim }) => persistentVolumeClaim?.claimName)
      .map(({ name }) => name),
  );
  const roots = (container.volumeMounts ?? [])
    .filter(({ name }) => claims.has(name))
    .map(({ mountPath }) => mountPath);
  assert.ok(roots.length > 0, "the Harness must mount its workspace PVC");
  const files = await readHarnessFiles(harnessNamespace, harnessPod, roots);
  assert.ok(files.length > 0, "the workspace must hold the Harness's session files");
  // Only file paths are reported, never content.
  assert.deepEqual(
    files
      .filter(({ content }) => credentials.some((credential) => content.includes(credential)))
      .map(({ path }) => path),
    [],
    "no workspace file may hold an upstream credential",
  );

  // Operator-facing diagnostics and logs of the active revision.
  const revisionPath = `/namespaces/${namespaceId}/agents/${agentId}/deployments/${revisionId}`;
  const diagnostics = await request("POST", `${revisionPath}/diagnostics`);
  assert.equal(diagnostics.status, 200, JSON.stringify(diagnostics.error));
  const runtime = await request("GET", `${revisionPath}/runtime`);
  assert.equal(runtime.status, 200, JSON.stringify(runtime.error));
  const observed = [
    ["deployment diagnostics", diagnostics],
    ["runtime status", runtime],
  ];
  const sources = runtime.data.sources.filter(({ available }) => available);
  assert.ok(sources.length > 0, "the revision must have a readable log source");
  for (const { id } of sources) {
    const logs = await request("GET", `${revisionPath}/runtime/logs?source=${id}&tailLines=1000`);
    assert.equal(logs.status, 200, JSON.stringify(logs.error));
    observed.push([`${id} runtime logs`, logs]);
  }
  // Audit evidence for the whole Namespace, including registration, update and withdrawal.
  const audit = await observerPool.query(
    "SELECT row_to_json(event)::text AS event FROM occ.audit_events event WHERE namespace_id = $1",
    [namespaceId],
  );
  assert.ok(audit.rowCount > 0, "the Namespace must have audit evidence");
  observed.push(["audit events", audit.rows.map(({ event }) => event)]);
  for (const [label, value] of observed) {
    const text = JSON.stringify(value);
    assert.equal(holdsCredential(text), false, `${label} must not hold an upstream credential`);
    assert.equal(text.includes(placeholderPrefix), false, `${label} must not hold a placeholder`);
  }
  // Counts only, for the run record.
  process.stderr.write(
    `OpenShell integration: credential absence scanned ${JSON.stringify({
      credentials: credentials.length,
      pods: agentPods.length,
      storedSecretsExcluded: stored.length,
      secrets: scanned.length,
      workspaceFiles: files.length,
      workspaceBytes: files.reduce((total, { content }) => total + content.length, 0),
      logSources: sources.map(({ id }) => id),
      auditEvents: audit.rowCount,
      matches: 0,
    })}.\n`,
  );
}

async function observeModelDelivery(topology, revision, sourceId) {
  const { openShellProviderName } =
    await import("../../apps/controller/src/backends/openshell/backend.ts");
  const modelName = openShellProviderName(sourceId);
  const gateway = topology.gatewayClient();
  const readSandbox = () =>
    gateway.getSandbox(
      { workspace: topology.placement, name: topology.providerSandboxName },
      AbortSignal.timeout(10_000),
    );
  const readProvider = (name) =>
    gateway.getProvider(topology.placement, name, AbortSignal.timeout(10_000));
  const attached = await readSandbox();
  assert.ok(attached?.id && attached.mainProcessInstanceId);

  async function withdraw() {
    const { request, agentPath } = topology;
    // The API records the withdrawal; only the worker's confirmed detach makes it revoked.
    const withdrawalPath = `${agentPath}/credential-sources/${sourceId}`;
    const requested = await request("POST", `${withdrawalPath}/withdraw`);
    assert.equal(requested.status, 202, JSON.stringify(requested.error));
    assert.equal(requested.data.revisionId, revision.id);
    assert.equal(typeof requested.data.requestedBy, "string");
    const revoked = await waitFor(
      "the worker to confirm credential revocation",
      async () => {
        const observed = await request("GET", `${withdrawalPath}/withdrawal`);
        assert.equal(observed.status, 200, JSON.stringify(observed.error));
        return observed.data.state === "revoked" && !observed.data.withdrawalInProgress
          ? observed.data
          : undefined;
      },
      180_000,
    );
    assert.ok(revoked.completedAt);
    assert.equal(revoked.requestedBy, requested.data.requestedBy);
    assert.equal(revoked.reason, "CREDENTIALS_WITHDRAWN");
    const unchanged = await request("GET", agentPath);
    assert.equal(unchanged.data.activeRevisionId, revision.id, "withdrawal must not redeploy");

    // A Harness can lose transport independently of credential delivery. Confirm that the
    // same native process lost its model Provider before accepting the negative model turn.
    const detached = await readSandbox();
    assert.equal(detached?.id, attached.id);
    assert.equal(detached?.mainProcessInstanceId, attached.mainProcessInstanceId);
    assert.ok(!detached.spec.providers.includes(modelName));
    return detached;
  }
  return { gateway, attached, modelName, readProvider, withdraw };
}

/**
 * Updates the source through the API, then withdraws it from the running Agent. After the
 * worker records `revoked`, a completed turn from the same running Codex app server must
 * fail this test. A rejected turn alone does not establish the cause of rejection.
 */
async function assertCredentialSourceUpdateAndLiveWithdrawal(topology) {
  const { request, namespaceId } = topology;
  const agentId = topology.agent.id;
  const sourceId = topology.agent.harnessAuth.sourceId;
  const current = await request("GET", `/namespaces/${namespaceId}/agents/${agentId}`);
  assert.equal(current.status, 200, JSON.stringify(current.error));
  const revision = { id: current.data.activeRevisionId, agentId };
  assert.ok(revision.id, "the replaced Agent must have an active revision");
  const harnessPod = await waitForManagedHarnessPod(topology.harnessNamespace, revision);
  const turn = async (prompt) =>
    requestCodexTurnFromGatewayPod({
      namespace: topology.gatewayPlacement,
      gatewayPod: await currentGatewayPod(topology),
      providerModel,
      prompt,
    });
  const before = `OCC-OPENSHELL-BEFORE-${randomUUID()}`;
  assert.match(
    readString(record(await turn(`Reply with exactly ${before}.`)).assistant),
    new RegExp(before),
  );
  // The same Pod and containers must serve both turns: revocation reaches the running Harness.
  const harnessProcess = async () => {
    const pod = await resource("pod", harnessPod.metadata.name, topology.harnessNamespace);
    return {
      uid: pod.metadata.uid,
      restarts: (pod.status?.containerStatuses ?? []).map(({ name, restartCount }) => [
        name,
        restartCount,
      ]),
    };
  };
  const servingBefore = await harnessProcess();
  const { gateway, attached, modelName, readProvider, withdraw } = await observeModelDelivery(
    topology,
    revision,
    sourceId,
  );
  // The Harness installs its runtime files through an Agent-owned Provider. The model
  // binding attaches a separate Source-owned delivery copy. Enumeration order is immaterial.
  const runtimeName = `oce-runtime-${hash(agentId, 24)}`;
  assert.deepEqual(attached.spec?.providers?.toSorted(), [runtimeName, modelName].toSorted());
  const runtime = await readProvider(runtimeName);
  assert.ok(runtime?.id);
  assert.equal(runtime.labels["openclaw.dev/namespace-id"], namespaceId);
  assert.equal(runtime.labels["openclaw.dev/agent-id"], agentId);
  assert.equal(runtime.config.oce_revision_id, revision.id);

  // Retry delivery on this revision, then update the static credential through its
  // write-only API. The running Harness must continue to serve authenticated turns.
  const push = observeCredentialPush(topology.placement, topology.providerSandboxName, modelName);
  const resynced = await credentialPush.run(push, () =>
    request("POST", `${topology.agentPath}/credentials/push`, { sources: [sourceId] }),
  );
  assert.equal(resynced.status, 200, "OpenShell credential push must return HTTP 200");
  assert.deepEqual(
    resynced.data.results,
    [{ sourceId, outcome: "succeeded" }],
    `OpenShell credential push must succeed. ${push.detail()}`,
  );
  const updateCredential = async (secret, previous) => {
    const response = await request(
      "PATCH",
      `/namespaces/${namespaceId}/credential-sources/${sourceId}`,
      { secret },
    );
    assertModelCredentialResponse(response, secret);
    assertModelCredentialResponse(response, modelCredential);
    assert.equal(response.status, 200, "the static Source update must reach its delivery Provider");
    assert.equal(response.data.id, sourceId);
    assert.equal(response.data.state, "ready");
    const current = await readProvider(modelName);
    assert.ok(current?.id && current.id === previous.id);
    assert.ok(BigInt(current.resourceVersion) > BigInt(previous.resourceVersion));
    return current;
  };
  // A no-op PATCH must not pass. Use two distinct values and require the same
  // delivery Provider to advance for each. Restore the real key before a model request.
  const original = await readProvider(modelName);
  assert.ok(original?.id);
  assert.equal(original.labels["openclaw.dev/credential-source-id"], sourceId);
  assert.equal(original.labels["openclaw.dev/namespace-id"], namespaceId);
  assert.equal(original.labels["openclaw.dev/credential-proxy-delivery"], "static");
  const sibling = topology.vaultCustody
    ? await deployAdditionalCredentialAgent(topology, sourceId)
    : undefined;
  let siblingTurn;
  let siblingSandbox;
  if (sibling !== undefined) {
    const current = await request("GET", sibling.path);
    assert.equal(current.status, 200, JSON.stringify(current.error));
    assert.equal(current.data.activeRevisionId, sibling.revision.id);
    assert.equal(current.data.harnessAuth.sourceId, sourceId);
    await assertWorkerCompleted({
      description: "credential sibling worker completion",
      events: topology.workerEvents,
      pool: topology.observerPool,
      namespaceId,
      agentId: sibling.agent.id,
      revisionId: sibling.revision.id,
    });
    siblingSandbox = await waitForManagedSandbox(topology.placement, sibling.agent.id);
    const harnessPod = await waitForManagedHarnessPod(topology.harnessNamespace, sibling.revision);
    assertManagedHarnessBinding(
      topology.harnessNamespace,
      sibling.revision,
      siblingSandbox,
      harnessPod,
    );
    const gatewayPodName = await currentGatewayPod(topology, sibling.agent.id);
    const gatewayPod = await waitFor("second Agent Gateway readiness", async () => {
      const pod = await resource("pod", gatewayPodName, topology.gatewayPlacement);
      return pod.status?.conditions?.some(
        ({ type, status }) => type === "Ready" && status === "True",
      )
        ? pod
        : undefined;
    });
    const transport = await readAgentTransportCredentials(
      topology.gatewayPlacement,
      sibling.agent.id,
    );
    const service = await topology
      .gatewayClient()
      .getService(
        topology.placement,
        siblingSandbox.metadata.labels["openshell.ai/sandbox-name"],
        "",
        AbortSignal.timeout(10_000),
      );
    assert.ok(service?.url, "The second Agent Harness must have an OpenShell service.");
    await waitFor("second Agent authenticated Harness exposure", async () =>
      (await observeExposedCodexAuthenticationBoundary(service.url, transport.appServerToken)) ===
      101
        ? true
        : undefined,
    );
    const siblingTopology = {
      ...topology,
      agent: sibling.agent,
      revision: sibling.revision,
      gatewayPod,
      harnessPod,
      appServerToken: transport.appServerToken,
    };
    siblingTurn = async (label) => {
      const nonce = `OCC-OPENSHELL-SIBLING-${label}-${randomUUID()}`;
      try {
        const response = await requestCodexTurnFromGatewayPod({
          namespace: topology.gatewayPlacement,
          gatewayPod: gatewayPodName,
          providerModel,
          prompt: `Reply with exactly ${nonce}.`,
          timeoutMs: 120_000,
        });
        assert.match(readString(record(response).assistant), new RegExp(nonce));
      } catch (error) {
        const secrets = turnFailureSecrets(siblingTopology);
        const stderr = redactLogLine(
          String(error?.stderr ?? error?.message ?? error),
          secrets,
          2_000,
        );
        const diagnostic = await gatewayTurnFailureDiagnostic(siblingTopology).catch(() => "");
        assert.fail(`The second Agent model turn failed ${label}: ${stderr}${diagnostic}`);
      }
    };
    // A successful turn before withdrawal distinguishes a broken sibling fixture from revocation.
    await siblingTurn("before-withdrawal");
  }
  const syntheticCredential = `synthetic-withdrawal-${randomUUID()}`;
  const synthetic = await updateCredential(syntheticCredential, original);
  await updateCredential(modelCredential, synthetic);
  if (topology.vaultCustody) {
    await assertAgentVisibleMaterialExcludesCredentials(topology, [syntheticCredential]);
  }
  const updated = `OCC-OPENSHELL-UPDATED-${randomUUID()}`;
  assert.match(
    readString(record(await turn(`Reply with exactly ${updated}.`)).assistant),
    new RegExp(updated),
  );

  const detached = await withdraw();
  assert.deepEqual(detached.spec?.providers, [runtimeName]);
  assert.equal((await readProvider(runtimeName))?.id, runtime.id);
  if (sibling !== undefined) {
    const retained = await gateway.getSandbox(
      {
        workspace: topology.placement,
        name: siblingSandbox.metadata.labels["openshell.ai/sandbox-name"],
      },
      AbortSignal.timeout(10_000),
    );
    assert.ok(
      retained?.spec?.providers?.includes(modelName),
      "the second Sandbox must retain its Source Provider",
    );
    assert.equal(
      (await readProvider(modelName))?.id,
      original.id,
      "withdrawal must retain the shared Provider",
    );
  }

  // A successful turn after withdrawal violates the live-revocation boundary.
  const after = `OCC-OPENSHELL-AFTER-${randomUUID()}`;
  let observation;
  let result;
  let rejected = false;
  try {
    result = await turn(`Reply with exactly ${after}.`);
  } catch (error) {
    rejected = true;
    observation = error instanceof Error ? error.message : String(error);
  }
  if (!rejected) {
    observation = JSON.stringify(result);
  }
  assert.equal(
    String(observation).includes(modelCredential),
    false,
    "a revoked turn must not expose the model key",
  );
  assert.equal(rejected, true, "a turn must not complete after credential withdrawal");
  assert.deepEqual(
    await harnessProcess(),
    servingBefore,
    "withdrawal must revoke from the running Harness without replacing or restarting it",
  );

  if (sibling !== undefined) {
    // Withdrawing one consumer must leave the shared Source attached and usable by the other.
    await siblingTurn("after-withdrawal");
    await removeCredentialTestAgent(topology, sibling, siblingSandbox);
  }

  // The active revision still references the source, so it cannot be deleted yet.
  const deletion = await request(
    "DELETE",
    `/namespaces/${namespaceId}/credential-sources/${sourceId}`,
  );
  assert.equal(deletion.status, 409, JSON.stringify(deletion.error));
}

// Each section keeps its newest matching lines within its own budget, so the Harness and
// OpenShell supervisor lines still fit the 16 KiB failure message after the Gateway's.
// Workspace-node disconnects (finding 1496) need the node host's close line and the
// supervisor's connection events, so those sources keep timestamps. Every clip runs after
// redaction: a value cut in half could no longer be matched by the reporter.
const turnDiagnosticLineChars = 400;
const turnDiagnosticErrorChars = 300;
const turnDiagnosticNoise =
  /identity scope grant elevated connection identity=occ-workspace-files|authenticated user (?:connected|disconnected) .*user=occ-workspace-files/u;

function turnDiagnosticLines(logs, pattern, budget, secrets) {
  return newestMatchingLogLines(logs, secrets, {
    pattern,
    exclude: turnDiagnosticNoise,
    budget,
    lineChars: turnDiagnosticLineChars,
  });
}

// Failure diagnostics read with a request timeout, so a stalled API server or log stream
// cannot hold them (finding 1550). A read retries a dropped transport once: kubectl reports
// its own request timeout as a transient failure, and each attempt may take the whole timeout.
function diagnosticKubectl(...args) {
  return retryKubectlRead(() => kubectl(diagnosticRequestTimeout, ...args), { attempts: 2 });
}

async function diagnosticResource(kind, name, namespace) {
  return JSON.parse(
    await diagnosticKubectl("get", kind, name, "--namespace", namespace, "-o", "json"),
  );
}

async function diagnosticResources(kind, namespace, read = diagnosticKubectl) {
  return JSON.parse(await read("get", kind, "--namespace", namespace, "-o", "json")).items;
}

// The network supervisor serving this Harness shares its boundary pair, as in the L7 denial
// proof below. Anything other than exactly one match reads no supervisor: another Agent's
// supervisor in the same namespace is not evidence for this Harness.
async function openShellSupervisorPod(topology, read = diagnosticKubectl) {
  if (topology.harnessPod === undefined) {
    throw new Error("no Harness Pod was found");
  }
  const boundaryPair = topology.harnessPod.metadata.labels?.["openshell.ai/boundary-pair"];
  if (!boundaryPair) {
    throw new Error("the Harness has no openshell.ai/boundary-pair label");
  }
  const supervisors = (await diagnosticResources("pods", topology.harnessNamespace, read)).filter(
    (pod) =>
      pod.metadata.labels?.["openshell.ai/boundary-role"] === "supervisor" &&
      pod.metadata.labels?.["openshell.ai/boundary-pair"] === boundaryPair,
  );
  if (supervisors.length !== 1) {
    throw new Error(`${supervisors.length} supervisor Pods match the Harness boundary pair`);
  }
  return supervisors[0];
}

// Finding 1882: the first Workspace read once answered 503 DEPENDENCY_UNAVAILABLE right after
// the Sandbox was ready. The API keeps the cause out of its answer. The read reaches the Agent
// Gateway through the Envoy Gateway and the host relay; a failed read records the Agent Gateway
// hop (its Pods, and its log including the Workspace identity's own connect lines), then how a
// second read answered after them (still failed, or a delay that passed). The test fails either
// way: a 503 right after "ready" may be a real readiness bug, so the read is not retried.
async function workspaceReadFailureDiagnostic({
  request,
  path,
  agentId,
  gatewayPlacement,
  secrets,
}) {
  const shown = (value, limit) =>
    redactLogLine(typeof value === "string" ? value : JSON.stringify(value), secrets, limit);
  const sections = [];
  try {
    const pods = (await diagnosticResources("pods", gatewayPlacement)).filter(
      (pod) =>
        pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
        pod.metadata.labels?.["openclaw.dev/agent"] === agentId,
    );
    const states = pods.map((pod) => ({
      name: pod.metadata.name,
      phase: pod.status?.phase,
      deleting: pod.metadata.deletionTimestamp !== undefined,
      conditions: (pod.status?.conditions ?? []).map(({ type, status, reason }) => ({
        type,
        status,
        reason,
      })),
      containers: (pod.status?.containerStatuses ?? []).map((status) => ({
        name: status.name,
        ready: status.ready,
        restartCount: status.restartCount,
        state: status.state,
      })),
    }));
    sections.push(`Agent Gateway Pods: ${shown(states, 2_000)}`);
    for (const pod of pods.slice(0, 2)) {
      const logs = await diagnosticKubectl(
        "logs",
        pod.metadata.name,
        "--namespace",
        gatewayPlacement,
        "--tail=500",
        "--timestamps",
      );
      sections.push(
        `Agent Gateway ${pod.metadata.name} log:\n${newestMatchingLogLines(logs, secrets, {
          pattern: /error|warn|fail|workspace|ready|listen|start|connect|hello|auth|denied|close/iu,
          budget: 4_000,
          lineChars: turnDiagnosticLineChars,
        })}`,
      );
    }
  } catch (error) {
    sections.push(
      `Agent Gateway diagnostics unavailable: ${shown(error?.message ?? String(error), 300)}`,
    );
  }
  try {
    const again = await request("GET", path);
    sections.push(
      `A second read after these diagnostics answered ${again.status}` +
        (again.status === 200 ? "" : ` ${shown(again.error, 300)}`),
    );
  } catch (error) {
    sections.push(`A second read failed: ${shown(error?.message ?? String(error), 300)}`);
  }
  return `\n${sections.join("\n")}`;
}

function turnFailureSecrets(topology, gatewayPassword) {
  return failureSecrets([
    process.env,
    {
      MODEL_CREDENTIAL: modelCredential,
      GATEWAY_PASSWORD: gatewayPassword,
      ...Object.fromEntries(
        (topology.upstreamGit?.secrets ?? []).map((secret, index) => [
          "TOOL_TOKEN_" + index,
          secret,
        ]),
      ),
      APP_SERVER_TOKEN: topology.appServerToken,
    },
  ]);
}

// `budgets` lets a caller that adds its own sections keep the whole message under 16 KiB.
// Without a Harness Pod (a replacement that never started one) only the Gateway is read.
function gatewayTurnFailureDiagnostic(topology, gatewayPassword, budgets) {
  return withinDiagnosticDeadline(
    () => readGatewayTurnFailureDiagnostic(topology, gatewayPassword, budgets),
    { timedOut: `\nGateway turn diagnostic timed out after ${diagnosticDeadlineMs / 1_000} s` },
  );
}

async function readGatewayTurnFailureDiagnostic(
  topology,
  gatewayPassword,
  { gateway = 5_000, harness = 4_000, supervisor = 4_000 } = {},
) {
  const secrets = turnFailureSecrets(topology, gatewayPassword);
  const missingHarness = new Error("no Harness Pod was found");
  const unavailable = (label, error) =>
    `${label} diagnostics unavailable: ${redactLogLine(
      error?.message ?? String(error),
      secrets,
      turnDiagnosticErrorChars,
    )}`;
  const sources = [
    {
      label: "Gateway",
      name: topology.gatewayPod.metadata.name,
      namespace: topology.gatewayPlacement,
      logArguments: ["--tail=2000"],
      budget: gateway,
      pattern:
        /error|warn|workspace|model|openai|worker|node|inference|turn|fetch|network|policy|disconnect|close|pair|reload|skill/iu,
    },
    topology.harnessPod === undefined
      ? { label: "Harness", lookupError: missingHarness }
      : {
          label: "Harness",
          name: topology.harnessPod.metadata.name,
          namespace: topology.harnessNamespace,
          logArguments: ["--container", "agent", "--tail=2000", "--timestamps"],
          budget: harness,
          pattern:
            /error|warn|workspace|model|openai|worker|node host|inference|turn|fetch|network|policy|disconnect|close|reconnect|frozen|mediation/iu,
        },
  ];
  try {
    const pod = await openShellSupervisorPod(topology);
    sources.push({
      label: `OpenShell supervisor ${pod.metadata.name}`,
      name: pod.metadata.name,
      namespace: topology.harnessNamespace,
      logArguments: ["--container", "supervisor", "--tail=2000", "--timestamps"],
      budget: supervisor,
      // OCSF CONFIG: lines record policy loads and changes, and a DENIED line names the refused
      // destination with its reason, such as a stale policy generation (finding 1496). Allowed
      // OCSF lines also carry `[policy:...]`, so the bare word would only add noise.
      pattern:
        /error|warn|lost|frozen|recover|reconnect|mediation|connection|disconnect|close|terminat|kill|expire|\bCONFIG:|\bDENIED\b|generation/iu,
    });
  } catch (error) {
    sources.push({ label: "OpenShell supervisor", lookupError: error });
  }
  const sections = [];
  for (const source of sources) {
    if (source.lookupError !== undefined) {
      sections.push(unavailable(source.label, source.lookupError));
      continue;
    }
    try {
      const logs = await diagnosticKubectl(
        "logs",
        source.name,
        "--namespace",
        source.namespace,
        ...source.logArguments,
      );
      sections.push(
        `${source.label} diagnostics:\n${turnDiagnosticLines(logs, source.pattern, source.budget, secrets)}`,
      );
    } catch (error) {
      sections.push(unavailable(source.label, error));
    }
  }
  try {
    if (topology.harnessPod === undefined) {
      throw missingHarness;
    }
    const pod = await diagnosticResource(
      "pod",
      topology.harnessPod.metadata.name,
      topology.harnessNamespace,
    );
    const containers = (pod.status?.containerStatuses ?? []).map((status) => ({
      name: status.name,
      state: status.state,
      restartCount: status.restartCount,
    }));
    // A terminated container's message can hold 4 KB; keep the other sections in the message.
    sections.push(
      `Harness Pod: ${redactLogLine(JSON.stringify({ phase: pod.status?.phase, containers }), secrets, 1_000)}`,
    );
  } catch (error) {
    sections.push(unavailable("Harness Pod status", error));
  }
  return `\n${sections.join("\n")}`;
}

async function requestGatewayTurns(context, topology, harnessId, recordCheckpoint) {
  const passwordSecret = await resource(
    "secret",
    `gateway-password-${hash(topology.agent.id)}`,
    topology.gatewayPlacement,
  );
  const gatewayPassword = Buffer.from(passwordSecret.data["gateway-password"], "base64").toString();
  const forwarding = await startGatewayPortForward(
    topology.gatewayPlacement,
    openShellGatewayName(topology.agent.id),
  );
  context.after(() => forwarding.stop());
  const sessionKey = `openshell-gateway-${randomUUID()}`;
  const nonces = [];
  const requestTurn = async () => {
    recordCheckpoint?.("turn-request", nonces.length + 1);
    const nonce = `OCC-OPENSHELL-GATEWAY-${randomUUID()}`;
    nonces.push(nonce);
    const prompt =
      harnessId === "codex"
        ? `Use the shell exec tool to run exactly printf '%s' '${nonce}'. Reply with its output.`
        : `Reply with exactly ${nonce}.`;
    let response;
    try {
      response = await fetch(`${forwarding.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gatewayPassword}`,
          "content-type": "application/json",
          "x-openclaw-session-key":
            harnessId === "codex" ? sessionKey : `openshell-native-${randomUUID()}`,
        },
        body: JSON.stringify({
          model: "openclaw/default",
          stream: false,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(180_000),
      });
    } catch (error) {
      const diagnostic = await gatewayTurnFailureDiagnostic(topology, gatewayPassword).catch(
        () => "",
      );
      assert.fail(
        `Agent Gateway turn request failed: ${error?.message ?? String(error)}${diagnostic}`,
      );
    }
    recordCheckpoint?.("response-read", nonces.length);
    const body = await response.text();
    recordCheckpoint?.("credential-absence", nonces.length);
    assert.equal(body.includes(modelCredential), false);
    assert.equal(body.includes(gatewayPassword), false);
    recordCheckpoint?.(
      "http-status",
      nonces.length,
      response.status,
      openShellGatewayErrorForm(response, body),
    );
    if (response.status !== 200) {
      const diagnostic = await gatewayTurnFailureDiagnostic(topology, gatewayPassword).catch(
        () => "",
      );
      assert.fail(
        `Gateway ${harnessId} turn ${nonces.length}: HTTP ${response.status}, expected 200.${diagnostic}`,
      );
    }
    recordCheckpoint?.("response-nonce", nonces.length);
    let content;
    try {
      content = JSON.parse(body).choices?.[0]?.message?.content;
    } catch {
      assert.fail("Gateway turn returned invalid JSON.");
    }
    assert.ok(
      typeof content === "string" && content.includes(nonce),
      "Gateway turn did not return the expected nonce.",
    );
  };

  // Codex reuses the Gateway session to cover the bridge's next-turn policy. Native
  // OpenClaw uses distinct sessions to exercise its multiple retained worker slots.
  await requestTurn();
  await requestTurn();
  if (harnessId === "codex") {
    recordCheckpoint?.("native-evidence", 0);
    // Inspect native, durable command records, not the model's claim that it ran printf.
    // The HTTP requests above must pass through the regular OpenClaw bridge.
    const claims = new Set(
      topology.harnessPod.spec.volumes
        .filter(({ persistentVolumeClaim }) => persistentVolumeClaim?.claimName)
        .map(({ name }) => name),
    );
    const roots = topology.harnessPod.spec.containers
      .find(({ name }) => name === "agent")
      .volumeMounts.filter(({ name }) => claims.has(name))
      .map(({ mountPath }) => mountPath);
    await waitFor(
      "successful native shell commands for both Gateway turns",
      async () => {
        const rollouts = await readHarnessFiles(
          topology.harnessNamespace,
          topology.harnessPod,
          roots,
        );
        // Both commands must complete in order in one native thread, not two fresh rollouts.
        return (
          rollouts.some(
            ({ path, content }) =>
              path.endsWith(".jsonl") &&
              hasOrderedDurableCommands(content.toString("utf8"), nonces),
          ) || undefined
        );
      },
      30_000,
    );
  }
  recordCheckpoint?.(null);
}

async function assertNativeOpenClawWorkspaceFiles(topology) {
  const path = `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}/workspace/files/AGENTS.md`;
  const content = "# Dedicated native OpenClaw\n";
  const written = await topology.request("PUT", path, { content });
  assert.equal(written.status, 200, JSON.stringify(written.error));
  const read = await topology.request("GET", path);
  assert.equal(read.status, 200, JSON.stringify(read.error));
  assert.deepEqual(read.data, { name: "AGENTS.md", content });
}

async function holdNativeOpenClawDemo(context, topology) {
  assert.ok(demoStatePath, "OCC_K3D_DEMO_STATE is required for the browser demo.");
  assert.equal(topology.controllerUrl, `http://127.0.0.1:${demoConsolePort}`);
  const forwarding = await fixture.startPortForwardTarget(
    topology.gatewayPlacement,
    `service/${openShellGatewayName(topology.agent.id)}`,
    `${demoControlUiPort}:8080`,
  );
  context.after(() => forwarding.stop());
  assert.equal(forwarding.url, `http://127.0.0.1:${demoControlUiPort}`);

  const passwordSecret = await resource(
    "secret",
    `gateway-password-${hash(topology.agent.id)}`,
    topology.gatewayPlacement,
  );
  const encodedGatewayPassword = passwordSecret.data?.["gateway-password"];
  assert.ok(encodedGatewayPassword, "the demo requires a direct Control UI password.");
  const gatewayPassword = Buffer.from(encodedGatewayPassword, "base64").toString();
  const controlUiUrl = `${forwarding.url}/new`;
  const consoleUrl = `${topology.controllerUrl}/console/agents?namespace=${topology.namespaceId}`;
  context.after(() => rm(demoStatePath, { force: true }));
  await writeFile(
    demoStatePath,
    `${JSON.stringify({
      namespace: topology.placement,
      namespaceId: topology.namespaceId,
      agentId: topology.agent.id,
      processId: String(process.pid),
      controlUiUrl,
      gatewayPassword,
      consoleUrl,
      consoleUsername: topology.credentials.email,
      consolePassword: topology.credentials.password,
    })}\n`,
    { mode: 0o600 },
  );

  process.stdout.write(
    [
      "",
      "OpenClaw",
      `  Control UI:  ${controlUiUrl}`,
      "  Password:    ./scripts/k3d copy openclaw-password",
      "",
      "OpenClaw Control Plane (OCC)",
      `  Console:   ${consoleUrl}`,
      `  Username:  ${topology.credentials.email}`,
      "  Password:  ./scripts/k3d copy occ-password",
      "",
      "Kubernetes",
      `  Namespace:     ${topology.placement}`,
      `  Namespace ID:  ${topology.namespaceId}`,
      `  Agent ID:      ${topology.agent.id}`,
      `  Kubeconfig:    ${process.env.OCC_TEST_KUBERNETES_KUBECONFIG}`,
      `  Context:       ${process.env.OCC_TEST_KUBERNETES_CONTEXT}`,
      "",
      "Both consoles are exposed only on loopback. Press Ctrl-C to remove the demo Agent resources.",
      "",
    ].join("\n"),
  );

  const stopForAbort = () => resolveDemoStop();
  context.signal.addEventListener("abort", stopForAbort, { once: true });
  try {
    await demoStopping;
  } finally {
    context.signal.removeEventListener("abort", stopForAbort);
  }
}

async function assertAuthenticatedNativePolicyScopes(topology, receipt) {
  receipt.primaryCheck = "agent.get";
  const current = await topology.request(
    "GET",
    `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}`,
  );
  receipt.primaryCheck = "agent.status-200";
  assert.equal(current.status, 200, JSON.stringify(current.error));
  receipt.primaryCheck = "agent.active-revision";
  assert.ok(current.data.activeRevisionId);
  receipt.primaryCheck = "sandbox.wait-active";
  const activeSandbox = await waitForManagedSandbox(topology.placement, topology.agent.id);
  receipt.primaryCheck = "sandbox.native-address";
  const nativeRequest = {
    workspace: topology.placement,
    sandbox: activeSandbox.metadata.labels["openshell.ai/sandbox-name"],
  };
  receipt.primaryCheck = "baseline.policy-status";
  const before = await topology
    .gatewayClient()
    .getPolicyStatus(nativeRequest, AbortSignal.timeout(10_000));
  receipt.primaryCheck = "baseline.sandbox";
  const sandbox = await topology
    .gatewayClient()
    .getSandbox(
      { workspace: nativeRequest.workspace, name: nativeRequest.sandbox },
      AbortSignal.timeout(10_000),
    );
  receipt.primaryCheck = "baseline.resource-version";
  assert.ok(sandbox?.resourceVersion);
  receipt.primaryCheck = "fixture.make-directory";
  const directory = await mkdtemp(join(tmpdir(), "oce-policy-scopes-"));
  const clients = [];
  const release = `openshell-${hash(topology.placement, 10)}`;
  const originalPath = join(directory, "original-values.json");
  const authenticatedPath = join(directory, "authenticated-values.json");
  let savedValues = false;
  const configureAuthentication = async (enabled, enterCheck) => {
    enterCheck("helm-upgrade");
    await executeFile(
      openShellHelmPath,
      [
        "upgrade",
        release,
        openShellHelmChart,
        "--namespace",
        topology.placement,
        "--kubeconfig",
        kubeconfigPath,
        "--kube-context",
        kubernetesContext,
        "--reset-values",
        "--values",
        enabled ? authenticatedPath : originalPath,
        "--wait",
        "--timeout",
        "240s",
      ],
      { timeout: 300_000, maxBuffer: 8 * 1024 * 1024 },
    );
    enterCheck("gateway-ready");
    await waitForOpenShellGateway(topology.placement);
    enterCheck("restart-forward");
    await topology.restartGatewayForward();
  };
  const cleanup = async () => {
    let cleanupCheck = "cleanup.close-client";
    try {
      for (const client of clients) {
        client.close();
      }
      try {
        if (savedValues) {
          await configureAuthentication(false, (check) => {
            cleanupCheck = "cleanup.restore-auth." + check;
          });
        }
      } catch (error) {
        // A later cleanup can replace this error; keep the first cleanup checkpoint.
        receipt.cleanupCheck = cleanupCheck;
        throw error;
      } finally {
        cleanupCheck = "cleanup.remove-directory";
        await rm(directory, { recursive: true, force: true });
        cleanupCheck = "cleanup.resume-worker";
        await topology.resumeWorker();
      }
    } catch (error) {
      receipt.cleanupCheck ??= cleanupCheck;
      throw error;
    }
  };
  receipt.primaryCheck = "fixture.pause-worker";
  await topology.pauseWorker();
  let cleanupFailure;
  try {
    receipt.primaryCheck = "fixture.read-helm-values";
    const original = await executeFile(
      openShellHelmPath,
      [
        "get",
        "values",
        release,
        "--output=json",
        "--namespace",
        topology.placement,
        "--kubeconfig",
        kubeconfigPath,
        "--kube-context",
        kubernetesContext,
      ],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
    );
    receipt.primaryCheck = "fixture.save-helm-values";
    await writeFile(originalPath, original.stdout, { mode: 0o600 });
    savedValues = true;
    receipt.primaryCheck = "fixture.parse-helm-values";
    const values = JSON.parse(original.stdout);
    receipt.primaryCheck = "fixture.prepare-auth-values";
    values.gatewayConfig = {
      ...values.gatewayConfig,
      "openshell.gateway.auth": { allow_unauthenticated_users: false },
      // Legacy chart values omit empty roles and retain OpenShell's nonempty defaults.
      "openshell.gateway.oidc": {
        issuer: topology.keycloak.issuer,
        audience: "openshell-cli",
        admin_role: "",
        user_role: "",
        scopes_claim: "oce_scopes",
      },
    };
    values.server.oidc = { ...values.server.oidc, caConfigMapName: "oce-gateway-extra-trust" };
    receipt.primaryCheck = "fixture.write-auth-values";
    await writeFile(authenticatedPath, JSON.stringify(values), { mode: 0o600 });
    // Replace the unauthenticated management configuration with the real HTTPS issuer.
    // Role-free OIDC mode still enforces each RPC's independently declared scopes.
    await configureAuthentication(true, (check) => {
      receipt.primaryCheck = "auth." + check;
    });
    const scopedClient = async (name) => {
      const path = join(directory, name);
      await writeFile(path, await topology.keycloak.scopedClientToken(name), { mode: 0o600 });
      const client = topology.gatewayClient({ mode: "bearerTokenFile", path });
      clients.push(client);
      return client;
    };
    receipt.primaryCheck = "client.reader";
    const reader = await scopedClient("policy-reader");
    receipt.primaryCheck = "client.recommender";
    const recommender = await scopedClient("policy-recommender");
    receipt.primaryCheck = "client.writer";
    const writer = await scopedClient("policy-writer");
    receipt.primaryCheck = "client.no-scopes";
    const noScopes = await scopedClient("policy-no-scopes");
    const read = (client) => client.getPolicyStatus(nativeRequest, AbortSignal.timeout(10_000));
    const recommendations = (client) =>
      client.getPolicyDrafts(nativeRequest, AbortSignal.timeout(10_000));
    const update = (client) =>
      client.updatePolicy(
        {
          ...nativeRequest,
          policy: before.policy,
          expectedResourceVersion: sandbox.resourceVersion,
          requestId: randomUUID(),
        },
        AbortSignal.timeout(10_000),
      );
    receipt.primaryCheck = "read.unauthenticated-code-16";
    await assert.rejects(read(topology.gatewayClient()), { code: 16 });
    receipt.primaryCheck = "read.reader-equals-baseline";
    assert.deepEqual(await read(reader), before);
    receipt.primaryCheck = "read.no-scopes-code-7";
    await assert.rejects(read(noScopes), { code: 7 });
    receipt.primaryCheck = "drafts.reader-code-7";
    await assert.rejects(recommendations(reader), { code: 7 });
    receipt.primaryCheck = "drafts.no-scopes-code-7";
    await assert.rejects(recommendations(noScopes), { code: 7 });
    receipt.primaryCheck = "drafts.recommender-rpc";
    const suggested = await recommendations(recommender);
    receipt.primaryCheck = "drafts.recommender-chunks-array";
    assert.ok(Array.isArray(suggested.chunks));
    receipt.primaryCheck = "read.recommender-code-7";
    await assert.rejects(read(recommender), { code: 7 });
    receipt.primaryCheck = "update.reader-code-7";
    await assert.rejects(update(reader), { code: 7 });
    receipt.primaryCheck = "update.no-scopes-code-7";
    await assert.rejects(update(noScopes), { code: 7 });
    receipt.primaryCheck = "read.writer-code-7";
    await assert.rejects(read(writer), { code: 7 });
    receipt.primaryCheck = "read.reader-unchanged-after-denials";
    assert.deepEqual(await read(reader), before, "rejected writes must preserve native state");
    // OpenShell deduplicates an unchanged loaded policy. A writer may resubmit it,
    // while the reader independently confirms that enforcement remains loaded.
    receipt.primaryCheck = "update.writer-rpc";
    await update(writer);
    receipt.primaryCheck = "read.reader-wait-loaded";
    const loaded = await waitFor(
      "authenticated native policy update to load",
      async () => {
        const current = await read(reader);
        return current.version >= before.version &&
          current.activeVersion === current.version &&
          current.state === "POLICY_STATUS_LOADED"
          ? current
          : undefined;
      },
      30_000,
    );
    receipt.primaryCheck = "read.loaded-policy-equals-baseline";
    assert.deepEqual(loaded.policy, before.policy);
    receipt.primaryCheck = "fixture.write-success-marker";
    process.stderr.write(
      "OpenShell integration: authenticated sandbox:read, config:read and config:write policy boundaries passed.\n",
    );
    receipt.primaryCheck = null;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      // The receipt retains the cleanup checkpoint when both operations fail.
      cleanupFailure = { error };
    }
  }
  if (cleanupFailure !== undefined) {
    throw cleanupFailure.error;
  }
}

/**
 * Writes a probe script into the shared workspace and has Codex run it, so each command is a
 * Sandbox process behind OpenShell's proxy and the model never composes a credentialed command.
 * Returns the turn and readers for the script's NAME=value output lines.
 */
async function runSandboxProbe(topology, nonce, script, harnessPod = topology.harnessPod) {
  const scriptPath = `/sandbox/oce/workspace/${nonce}.sh`;
  await kubectl(
    "exec",
    harnessPod.metadata.name,
    "--namespace",
    topology.harnessNamespace,
    "--container",
    "agent",
    "--",
    "sh",
    "-c",
    `printf '%s' '${Buffer.from(script).toString("base64")}' | base64 -d > ${scriptPath} && ` +
      `chmod 0644 ${scriptPath}`,
  );
  // Every credential the suite holds is checked on each turn, before any of it is printed.
  const secrets = () => [modelCredential, ...(topology.upstreamGit?.secrets ?? [])].filter(Boolean);
  const traceSecrets = failureSecrets([
    process.env,
    Object.fromEntries(secrets().map((value, index) => [`PROBE_CREDENTIAL_${index}`, value])),
  ]);
  const { result, run, traces } = await observeSandboxProbe({
    nonce,
    traceSecrets,
    async requestTurn(attempt) {
      if (attempt > 1) {
        await delay(20_000);
      }
      const turn = await requestCodexTurnFromGatewayPod({
        namespace: topology.gatewayPlacement,
        gatewayPod: await currentGatewayPod(topology),
        providerModel,
        prompt:
          `Use the shell exec tool to run exactly this one command: bash ${scriptPath}. ` +
          `Then reply with exactly ${nonce}.`,
      });
      const serialized = JSON.stringify(turn);
      assert.equal(
        secrets().some((value) => serialized.includes(value)),
        false,
        "a probe turn must not expose a credential.",
      );
      return observedTurn(turn);
    },
  });
  if (run === undefined) {
    process.stderr.write(
      `OpenShell integration: turns that skipped the probe:\n${traces.join("\n")}\n`,
    );
    // Codex logs why a tool call did not run, such as a dropped model stream. Lines that could
    // carry a credential or placeholder are dropped.
    const logs = await kubectl(
      "logs",
      harnessPod.metadata.name,
      "--namespace",
      topology.harnessNamespace,
      "--container",
      "agent",
      "--tail=400",
    ).catch((error) => `logs unavailable: ${error.message}`);
    const relevant = String(logs)
      .split("\n")
      .filter((line) => /error|retry|retrying|disconnect|stream|tool|exec/i.test(line))
      .filter((line) => !/bearer|eyJ|openshell:resolve/i.test(line))
      .filter((line) => secrets().every((value) => !line.includes(value)))
      .slice(-30);
    process.stderr.write(
      `OpenShell integration: Harness log after a skipped probe:\n${relevant.join("\n")}\n`,
    );
  }
  assert.ok(run, `No probe command was observed in three turns.\n${traces.join("\n")}`);
  if (traces.length > 0) {
    process.stderr.write(
      `OpenShell integration: the probe ran after these turns without a probe command:\n${traces.join("\n")}\n`,
    );
  }
  assert.match(readString(record(result).assistant), new RegExp(nonce));
  const output = String(run.aggregatedOutput ?? "");
  const value = (name) => new RegExp(`^${name}=(.*)$`, "m").exec(output)?.[1]?.trim() ?? null;
  const exitCode = (name) => {
    const code = value(`${name}_EXIT`);
    return code === null ? null : Number(code);
  };
  return { result, run, value, exitCode };
}

const untrustedModelDnsFile = "oce-untrusted-model.server";
// The address the model host currently resolves to through the override, if any.
let modelDnsOverride;

/**
 * Points cluster DNS for the model host at `address`, or restores it when `address` is undefined,
 * and waits until cluster DNS answers accordingly. The Agent Gateway Pod uses cluster DNS
 * directly; the Harness Pod resolves only through the Sandbox's policy resolver. k3s CoreDNS
 * imports *.server files from the optional coredns-custom ConfigMap.
 */
async function setModelProviderDns(topology, address) {
  // Record the override before changing DNS, so a restore after a failed change still waits
  // for the address that change may have applied.
  const replaced = modelDnsOverride;
  modelDnsOverride = address ?? replaced;
  const directory = await mkdtemp(join(tmpdir(), "openshell-model-dns-"));
  try {
    if (address === undefined) {
      await kubectl(
        "delete",
        "configmap",
        "coredns-custom",
        "--namespace",
        "kube-system",
        "--ignore-not-found=true",
      );
    } else {
      const path = join(directory, "coredns-custom.json");
      await writeFile(
        path,
        JSON.stringify({
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: { name: "coredns-custom", namespace: "kube-system" },
          data: {
            // A short TTL keeps a cached override from outliving the check.
            [untrustedModelDnsFile]: [
              `${modelEndpoint.hostname}:53 {`,
              "    hosts {",
              `        ${address} ${modelEndpoint.hostname}`,
              "        ttl 5",
              "    }",
              "}",
              "",
            ].join("\n"),
          },
        }),
        { mode: 0o600 },
      );
      await kubectl("create", "-f", path);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  await kubectl("rollout", "restart", "deployment/coredns", "--namespace", "kube-system");
  await kubectl(
    "rollout",
    "status",
    "deployment/coredns",
    "--namespace",
    "kube-system",
    "--timeout=120s",
  );
  await waitFor(
    `${modelEndpoint.hostname} to resolve ${address === undefined ? "publicly" : `to ${address}`}`,
    async () => {
      const resolvers = (await resources("pods", "kube-system")).filter(
        (pod) =>
          pod.metadata.labels?.["k8s-app"] === "kube-dns" &&
          pod.metadata.deletionTimestamp === undefined,
      );
      if (resolvers.length !== 1) {
        return undefined;
      }
      const resolved = await resolveModelProvider(
        topology,
        await currentGatewayPod(topology),
      ).catch(() => "");
      if (address === undefined) {
        return resolved !== "" && resolved !== replaced ? true : undefined;
      }
      return resolved === address ? true : undefined;
    },
    180_000,
  );
  modelDnsOverride = address;
}

async function resolveModelProvider(topology, gatewayPod) {
  const lookup = [
    `require("node:dns").promises.lookup(${JSON.stringify(modelEndpoint.hostname)}, { family: 4 }).then(`,
    "  ({ address }) => process.stdout.write(address),",
    '  () => process.stdout.write(""));',
  ].join("\n");
  return kubectl(
    "exec",
    gatewayPod,
    "--namespace",
    topology.gatewayPlacement,
    "--",
    "node",
    "-e",
    lookup,
  );
}

function modelEndpointSupportsDnsProofs() {
  return isIP(modelEndpoint.hostname) === 0;
}

/**
 * OpenShell must reach the model host and reject its untrusted certificate before
 * sending the request or inserting the model key into an upstream request.
 * It runs on a freshly replaced Harness, which holds no connection to the real provider.
 */
async function assertModelRouteRefusesUntrustedUpstream(topology, replacementId) {
  // Cluster DNS cannot redirect an endpoint selected by address; report the gap instead.
  if (!modelEndpointSupportsDnsProofs()) {
    process.stderr.write(
      "OpenShell integration: untrusted model upstream not tested; the model endpoint is an address.\n",
    );
    return;
  }
  const { request, namespaceId, untrustedTls } = topology;
  const agentId = topology.agent.id;
  const current = await request("GET", `/namespaces/${namespaceId}/agents/${agentId}`);
  assert.equal(current.status, 200, JSON.stringify(current.error));
  assert.equal(
    current.data.activeRevisionId,
    replacementId,
    "The outage must exercise the verified replacement revision.",
  );
  const harnessPod = await waitForManagedHarnessPod(topology.harnessNamespace, {
    id: current.data.activeRevisionId,
    agentId,
  });
  assert.equal(
    await fixture.maybeResource("configmap", "coredns-custom", "kube-system"),
    undefined,
    "the disposable cluster must not carry a CoreDNS override before this check.",
  );
  const eventsBefore = (await untrustedTls.events()).length;
  let rejected = false;
  let observation;
  let rejection;
  let gatewayPod;
  let failure;
  try {
    await setModelProviderDns(topology, untrustedTls.address);
    const nonce = `OCC-OPENSHELL-UNTRUSTED-${randomUUID()}`;
    try {
      gatewayPod = await currentGatewayPod(topology);
      observation = JSON.stringify(
        await requestCodexTurnFromGatewayPod({
          namespace: topology.gatewayPlacement,
          gatewayPod,
          providerModel,
          prompt: `Reply with exactly ${nonce}.`,
        }),
      );
    } catch (error) {
      rejected = true;
      observation = error instanceof Error ? error.message : String(error);
      // The kubectl error message starts with the whole probe script; its stderr says why.
      if (typeof error?.stderr === "string") {
        rejection = error.stderr.trim() || "kubectl returned no stderr; probe command omitted.";
      }
    }
  } catch (error) {
    failure = error;
  }
  // Restore DNS before any assertion; keep the first error if both steps fail.
  try {
    await setModelProviderDns(topology, undefined);
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) {
    throw failure;
  }
  const events = (await untrustedTls.events()).slice(eventsBefore);
  const observed = {
    turnRejected: rejected,
    // Counted only for the model host, so the failures belong to the model route.
    tlsFailures: events.filter(
      ({ event, servername }) => event === "tls-error" && servername === modelEndpoint.hostname,
    ).length,
    handshakes: events.filter(({ event }) => event === "tls-established").length,
    requests: events.filter(({ event }) => event === "request").length,
  };
  process.stderr.write(
    `OpenShell integration: untrusted model upstream ${JSON.stringify(observed)}.\n`,
  );
  assert.equal(
    String(observation).includes(modelCredential),
    false,
    "a refused model route must not expose the model key",
  );
  assert.equal(rejected, true, "a model turn must not complete through an untrusted upstream.");
  const refused = observed.tlsFailures > 0 && observed.handshakes === 0 && observed.requests === 0;
  const detail = refused
    ? ""
    : await untrustedUpstreamFailureDetail(topology, {
        harnessPod,
        gatewayPod,
        observed,
        text: rejection ?? observation,
      });
  assert.ok(
    observed.tlsFailures > 0,
    `OpenShell must attempt and refuse the upstream handshake.${detail}`,
  );
  assert.equal(observed.handshakes, 0, `no upstream handshake may complete.${detail}`);
  assert.equal(observed.requests, 0, `no model request, or key, may reach the upstream.${detail}`);
}

// Finding 1507: a turn refused with no upstream event failed before OpenShell tried the
// untrusted upstream (the DNS override unseen, or the Gateway failing first as in 1496).
// The turn's text is redacted before it is cut, and stays small enough that the Gateway,
// Harness and supervisor sections still fit the 16 KiB failure message.
const untrustedTurnObservationChars = 1_000;

// A failure diagnostic redacts the Gateway password when it can read it, and runs without it.
async function diagnosticGatewayPassword(topology) {
  const passwordSecret = await diagnosticResource(
    "secret",
    `gateway-password-${hash(topology.agent.id)}`,
    topology.gatewayPlacement,
  ).catch(() => undefined);
  const encodedPassword = passwordSecret?.data?.["gateway-password"];
  return encodedPassword === undefined
    ? undefined
    : Buffer.from(encodedPassword, "base64").toString();
}

async function untrustedUpstreamFailureDetail(
  topology,
  { harnessPod, gatewayPod, observed, text },
) {
  const gatewayPassword = await diagnosticGatewayPassword(topology);
  const secrets = turnFailureSecrets(topology, gatewayPassword);
  const shown = redactLogLine(String(text), secrets, untrustedTurnObservationChars);
  const detail = `\nTurn observation: ${shown}`;
  if (observed.tlsFailures !== 0 || observed.handshakes !== 0 || observed.requests !== 0) {
    return detail;
  }
  if (gatewayPod === undefined) {
    // The turn never ran: finding no running Gateway Pod counted as the refusal.
    return `${detail}\nNo running Agent Gateway Pod was found for the turn.`;
  }
  // The diagnostic reads the replacement's Harness and the Gateway Pod that ran the turn.
  const diagnostic = await gatewayTurnFailureDiagnostic(
    { ...topology, harnessPod, gatewayPod: { metadata: { name: gatewayPod } } },
    gatewayPassword,
  );
  return `${detail}${diagnostic}`;
}

// Finding 1532: the replacement never became active and the worker diagnostic alone could not
// say why. The message carries the persisted revision and queue state with the collapsed
// worker events, which Harness and Gateway Pods the replacement has, and the turn diagnostic's
// Gateway, Harness and supervisor sections for them. Budgets keep it under 16 KiB. The clip
// keeps the start, so the events there run newest first.
const replacementPodsChars = 600;

async function replacementActivationDiagnostic(topology, revision, worker) {
  const gatewayPassword = await diagnosticGatewayPassword(topology);
  const secrets = turnFailureSecrets(topology, gatewayPassword);
  const sections = [workerFailureDetail(worker, secrets)];
  // Prefer the newest Pod that is not terminating; a rolling Gateway may have only that one.
  const newest = (pods) => {
    const byAge = [...pods].sort((a, b) =>
      String(b.metadata.creationTimestamp).localeCompare(String(a.metadata.creationTimestamp)),
    );
    return byAge.find(({ metadata }) => metadata.deletionTimestamp === undefined) ?? byAge[0];
  };
  const describe = (pod) => ({
    name: pod.metadata.name,
    phase: pod.status?.phase,
    deleting: pod.metadata.deletionTimestamp !== undefined,
    ready: pod.status?.conditions?.find(({ type }) => type === "Ready")?.status,
  });
  let harnessPod;
  let gatewayPod;
  try {
    const agentPods = (await diagnosticResources("pods", topology.harnessNamespace)).filter(
      (pod) =>
        pod.metadata.labels?.["openclaw.dev/workload-role"] === "agent" &&
        pod.metadata.labels?.["openclaw.dev/agent"] === revision.agentId &&
        pod.metadata.labels?.["openclaw.dev/revision"] === revision.id,
    );
    const gatewayPods = (await diagnosticResources("pods", topology.gatewayPlacement)).filter(
      (pod) =>
        pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
        pod.metadata.labels?.["openclaw.dev/agent"] === revision.agentId,
    );
    harnessPod = newest(agentPods);
    gatewayPod = newest(gatewayPods);
    sections.push(
      `Replacement Pods: ${redactLogLine(
        JSON.stringify({
          harness: agentPods.map(describe),
          gateway: gatewayPods.map(describe),
        }),
        secrets,
        replacementPodsChars,
      )}`,
    );
  } catch (error) {
    sections.push(
      `Replacement Pods unavailable: ${redactLogLine(
        error?.message ?? String(error),
        secrets,
        turnDiagnosticErrorChars,
      )}`,
    );
  }
  if (gatewayPod === undefined) {
    sections.push("No Agent Gateway Pod was found for the replacement.");
    return `\n${sections.join("\n")}`;
  }
  const diagnostic = await gatewayTurnFailureDiagnostic(
    { ...topology, harnessPod, gatewayPod },
    gatewayPassword,
    { gateway: 4_000, harness: 3_000, supervisor: 4_000 },
  );
  return `\n${sections.join("\n")}${diagnostic}`;
}

// A direct dial to an empty Service can hang past the turn deadline. Close the
// incoming TLS connection as soon as the fixed upstream dial fails. The relay
// never terminates TLS and records only the outcome, never the client bytes.
async function startModelOutageRelay(context, namespace, address) {
  const program = `
    const net = require("node:net");
    net.createServer((client) => {
      client.on("error", () => client.destroy());
      client.once("data", (first) => {
        if (first[0] !== 22) return client.destroy();
        const upstream = net.connect(${modelPort}, ${JSON.stringify(address)});
        const timer = setTimeout(() => finish("timeout"), 2000);
        function finish(outcome) {
          clearTimeout(timer);
          console.log(outcome);
          upstream.destroy();
          client.destroy();
        }
        upstream.once("connect", () => finish("connected"));
        upstream.once("error", () => finish("refused"));
      });
    }).listen(8444, "0.0.0.0");
  `;
  await kubectl(
    "run",
    "model-relay",
    "--namespace",
    namespace,
    `--image=${gatewayImage}`,
    "--image-pull-policy=IfNotPresent",
    "--restart=Never",
    "--port=8444",
    "--command",
    "--",
    "node",
    "-e",
    program,
  );
  return {
    address: await exposeModelUpstream(context, namespace, "model-relay", 8444),
    outcomes: async () =>
      (await kubectl("logs", "pod/model-relay", "--namespace", namespace))
        .split("\n")
        .filter(Boolean),
  };
}

async function assertModelProviderOutageFailsClosed(context, topology, replacementId) {
  if (!modelEndpointSupportsDnsProofs()) {
    process.stderr.write(
      "OpenShell integration: model provider outage not tested; the model endpoint is an address.\n",
    );
    return;
  }
  const { request, namespaceId, untrustedTls } = topology;
  const agentPath = `/namespaces/${namespaceId}/agents/${topology.agent.id}`;
  const current = await request("GET", agentPath).catch(() => {
    throw new Error("Could not read the Agent before the model outage.");
  });
  assert.equal(current.status, 200, "Could not read the Agent before the model outage.");
  assert.equal(
    current.data.activeRevisionId,
    replacementId,
    "The outage must exercise the verified replacement revision.",
  );
  const revisionId = current.data.activeRevisionId;
  assert.ok(
    typeof revisionId === "string" && revisionId.trim(),
    "model outage requires an active revision",
  );
  // `kubectl create service clusterip` selects app=<name>, which no Pod carries.
  await kubectl(
    "create",
    "service",
    "clusterip",
    "model-outage",
    "--namespace",
    untrustedTls.namespace,
    ...[...new Set([443, modelPort])].map((port) => `--tcp=${port}:${port}`),
  ).catch(() => {
    throw new Error("Could not create the model outage Service.");
  });
  let restoreDns = false;
  let outageTurn;
  let destinationStillEmpty = false;
  let dials = [];
  let failure;
  let stage = "Service read";
  try {
    const outage = await resource("service", "model-outage", untrustedTls.namespace);
    const address = outage.spec.clusterIP;
    assert.ok(isIP(address), "model outage requires a Service address");
    stage = "outage relay";
    const relay = await startModelOutageRelay(context, untrustedTls.namespace, address);
    restoreDns = true;
    stage = "DNS override";
    await setModelProviderDns(topology, relay.address);
    stage = "Gateway Pod lookup";
    const gatewayPod = await currentGatewayPod(topology);
    assert.ok(gatewayPod, "model outage requires a Gateway Pod");
    const checkDestination = async () => {
      const service = await resource("service", "model-outage", untrustedTls.namespace);
      assert.ok(outage.metadata.uid && service.metadata.uid === outage.metadata.uid);
      assert.equal(service.spec.clusterIP, address);
      assert.ok(
        service.spec.ports.some((entry) => entry.port === modelPort && entry.protocol === "TCP"),
      );
      const slices = (await resources("endpointslices", untrustedTls.namespace)).filter(
        (slice) => slice.metadata.labels?.["kubernetes.io/service-name"] === "model-outage",
      );
      assert.ok(
        slices.length &&
          slices.every(
            ({ endpoints }) =>
              endpoints === null || (Array.isArray(endpoints) && endpoints.length === 0),
          ),
      );
      assert.equal(await resolveModelProvider(topology, gatewayPod), relay.address);
    };
    stage = "destination before turn";
    await checkDestination();
    const before = await relay.outcomes();
    stage = "turn observation";
    outageTurn = await observeFailedGatewayTurn(
      (options) =>
        requestCodexTurnFromGatewayPod({
          namespace: topology.gatewayPlacement,
          gatewayPod,
          providerModel,
          prompt: `Reply with exactly OCC-OPENSHELL-OUTAGE-${randomUUID()}.`,
          ...options,
        }),
      modelCredential,
    );
    dials = (await relay.outcomes()).slice(before.length);
    // Keep recovery independent even if the second destination check fails.
    destinationStillEmpty = await checkDestination().then(
      () => true,
      () => false,
    );
  } catch {
    failure = new Error(`Model outage ${stage} failed.`);
  }
  // Restore DNS first and attempt Service deletion even if restoration fails.
  if (restoreDns) {
    try {
      await setModelProviderDns(topology, undefined);
    } catch {
      failure ??= new Error("Model outage DNS restoration failed.");
    }
  }
  try {
    await kubectl(
      "delete",
      "service",
      "model-outage",
      "--namespace",
      untrustedTls.namespace,
      "--ignore-not-found",
    );
  } catch {
    failure ??= new Error("Model outage Service deletion failed.");
  }
  if (failure !== undefined) {
    throw failure;
  }
  const nonce = `OCC-OPENSHELL-RECOVERED-${randomUUID()}`;
  const recovered = await requestCodexTurnFromGatewayPod({
    namespace: topology.gatewayPlacement,
    gatewayPod: await currentGatewayPod(topology).catch(() => {
      throw new Error("Model outage recovery Pod lookup failed.");
    }),
    providerModel,
    prompt: `Reply with exactly ${nonce}.`,
  }).catch(() => {
    throw new Error("Model outage recovery turn failed.");
  });
  const after = await request("GET", agentPath).catch(() => {
    throw new Error("Could not read the Agent after the model outage.");
  });
  assert.equal(after.status, 200, "Could not read the Agent after the model outage.");
  const observed = {
    outageTurn,
    destinationStillEmpty,
    recoveredTurn: new RegExp(nonce).test(String(record(recovered).assistant)),
    sameRevision: after.data.activeRevisionId === revisionId,
  };
  process.stderr.write(
    `OpenShell integration: model provider outage ${JSON.stringify(observed)}.\n`,
  );
  assert.equal(
    containsModelCredential(recovered, modelCredential),
    false,
    "the recovery request must not expose the model key",
  );
  assert.equal(
    outageTurn,
    "accepted failed turn",
    "expected an acknowledged turn and its failed terminal",
  );
  assert.ok(dials.length > 0, "The model outage must reach the TLS relay during the turn.");
  assert.ok(
    dials.every((outcome) => outcome === "timeout" || outcome === "refused"),
    "Every relay dial to the empty model Service must fail.",
  );
  assert.ok(destinationStillEmpty, "could not verify the same empty destination after the turn");
  // Recovery must succeed on the original revision.
  assert.equal(observed.recoveredTurn, true, "the recovery turn must return the expected reply.");
  assert.equal(observed.sameRevision, true, "the active revision must match its pre-outage value.");
}

async function assertUpstreamGitRelay(topology, harnessPod) {
  const { upstreamGit } = topology;
  // Check the actual pinned supervisor before asking Git to present a credential.
  // github.com must use the one controlled CONNECT relay, including during failure.
  const paired = await openShellSupervisorPod({ ...topology, harnessPod }, kubectl);
  const supervisor = paired.spec.containers.find(
    ({ command }) => command?.[0] === "/openshell-supervisor",
  );
  assert.ok(supervisor, "Expected the OpenShell supervisor command.");
  for (const [flag, expected] of [
    ["--upstream-proxy", upstreamGit.upstreamProxy.url],
    ["--upstream-no-proxy", upstreamGit.upstreamProxy.noProxy],
    ["--upstream-proxy-ca-bundle", "/.openshell/supervisor/upstream-proxy-ca.pem"],
    ["--additional-ca-bundle", "/etc/openshell/tls/additional/ca-bundle.pem"],
  ]) {
    assert.equal(supervisor.command.filter((arg) => arg === flag).length, 1);
    assert.equal(supervisor.command[supervisor.command.indexOf(flag) + 1], expected);
  }
  assert.ok(supervisor.command.includes("--upstream-proxy-connect-by-hostname"));
}

/**
 * Disconnect the read-only Git upstream while the same Codex Harness and CONNECT
 * relay stay up.
 */
async function assertToolUpstreamOutageFailsClosed(topology, replacementId) {
  const { request, namespaceId, upstreamGit } = topology;
  const agentId = topology.agent.id;
  const current = await request("GET", `/namespaces/${namespaceId}/agents/${agentId}`);
  assert.equal(current.status, 200, JSON.stringify(current.error));
  assert.equal(
    current.data.activeRevisionId,
    replacementId,
    "The outage must exercise the verified replacement revision.",
  );
  const revision = { id: current.data.activeRevisionId, agentId };
  const harnessPod = await waitForManagedHarnessPod(topology.harnessNamespace, revision);
  await assertUpstreamGitRelay(topology, harnessPod);
  const probe = async (label) => {
    const nonce = `openshell-tool-${label}-${randomUUID()}`;
    const script = upstreamGitProbeScript();
    const { value } = await runSandboxProbe(topology, nonce, script, harnessPod);
    return parseUpstreamGitResult(value);
  };
  const selectPods = (app) =>
    kubectl(
      "patch",
      "service",
      "token-echo",
      "--namespace",
      upstreamGit.namespace,
      "--type=merge",
      "--patch",
      JSON.stringify({ spec: { selector: { app } } }),
    );
  const waitForEndpoints = (ready) =>
    waitFor(`token-echo endpoints ${ready ? "ready" : "removed"}`, async () => {
      const slices = (await resources("endpointslices", upstreamGit.namespace)).filter(
        (slice) => slice.metadata.labels?.["kubernetes.io/service-name"] === "token-echo",
      );
      const serving = slices.some((slice) =>
        (slice.endpoints ?? []).some((endpoint) => endpoint.conditions?.ready === true),
      );
      return serving === ready ? true : undefined;
    });
  const assertRead = async (label, before) => {
    const read = await probe(label);
    assert.equal(read.exitCode, 0, JSON.stringify(read));
    assert.equal(read.result, "matched");
    assert.equal(
      read.receivedHttp,
      "1",
      "The same client must report an HTTP response on a successful read.",
    );
    const after = await upstreamGit.receipt();
    assertUpstreamGitRead(before, after);
    return after;
  };
  const receiptBefore = await assertRead("before", await upstreamGit.receipt());
  let outage;
  let receiptWhileDown;
  let failure;
  try {
    await selectPods("token-echo-outage");
    await waitForEndpoints(false);
    outage = await probe("outage");
    receiptWhileDown = await upstreamGit.receipt();
    // Print it now: if the recovery fails, this is the only record of the outage probe.
    process.stderr.write(`OpenShell integration: tool upstream down ${JSON.stringify(outage)}.\n`);
  } catch (error) {
    failure = error;
  }
  // Restore the upstream even if the probe or receipt read failed; keep the first error.
  try {
    await selectPods("token-echo");
    await waitForEndpoints(true);
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) {
    throw failure;
  }

  assert.equal(
    outage.receivedHttp,
    "0",
    "The unavailable Git upstream must return no HTTP response.",
  );
  assert.equal(outage.exitCode, 128, "Git must fail when the upstream is unreachable.");
  assert.equal(outage.result, "failed");
  assert.equal(receiptWhileDown.instance, receiptBefore.instance);
  assert.deepEqual(
    receiptWhileDown.requests,
    receiptBefore.requests,
    "No request may reach the receiver during the outage.",
  );
  assert.equal(receiptWhileDown.connects, receiptBefore.connects + 1);
  assert.equal(
    receiptWhileDown.failedConnections,
    receiptBefore.failedConnections + 1,
    "The relay must finish a failed dial to the unavailable upstream.",
  );
  await assertRead("recovered", receiptWhileDown);
  const samePod = await waitForManagedHarnessPod(topology.harnessNamespace, revision);
  assert.equal(samePod.metadata.uid, harnessPod.metadata.uid);
}

/**
 * @param {Parameters<typeof pollReplacementActivation>[0] & {
 *   replacementNode?: Pick<ReturnType<typeof createReplacementNodeObservation>, "begin" | "finish">,
 *   diagnoseRevision: (revisionId: string) => Promise<unknown>
 * }} topology
 * @param {{ data: { id: string } }} redeployed
 * @param {import("node:test").TestContext} testContext
 * @param {typeof waitFor} [poll]
 * @param {typeof replacementActivationDiagnostic} [diagnose]
 */
export async function waitForReplacementActivation(
  topology,
  redeployed,
  testContext,
  poll = waitFor,
  diagnose = replacementActivationDiagnostic,
) {
  topology.replacementNode?.begin(redeployed.data.id);
  try {
    await pollReplacementActivation(topology, redeployed.data.id, poll);
  } catch (error) {
    const observation = topology.replacementNode?.finish();
    if (observation !== undefined) {
      testContext.diagnostic(
        `Last completed pending replacement Compute decision: ${observation}.`,
      );
    }
    const worker = await topology.diagnoseRevision(redeployed.data.id);
    // A diagnostic that fails or stalls itself must not replace the timeout it explains.
    const detail = await withinDiagnosticDeadline(
      () =>
        diagnose(topology, redeployed.data, worker).catch(
          (diagnosticError) =>
            `\nReplacement diagnostic unavailable: ${diagnosticError?.name ?? "Error"}`,
        ),
      { timedOut: `\nReplacement diagnostic timed out after ${diagnosticDeadlineMs / 1_000} s` },
    );
    // Keep the timeout's own stack, which names this wait, and add the evidence to its message.
    if (error instanceof Error) {
      error.message = `${error.message}${detail}`;
      throw error;
    }
    assert.fail(`${String(error)}${detail}`);
  } finally {
    topology.replacementNode?.finish();
  }
}

async function assertDuplicateReconciliationDoesNotDuplicateOpenShell(topology, testContext) {
  // Suspending the upstream Sandbox removes its Pod while retaining the provider resource.
  // Stop must still find the retained Sandbox without relying on Pod observation.
  await kubectl(
    "patch",
    "sandbox",
    topology.sandbox.metadata.name,
    "--namespace",
    topology.harnessNamespace,
    "--type=merge",
    "--patch",
    JSON.stringify({ spec: { operatingMode: "Suspended" } }),
  );
  await waitFor(
    `suspended OpenShell Pod ${topology.harnessPod.metadata.name} deletion`,
    async () =>
      (await fixture.maybeResource(
        "pod",
        topology.harnessPod.metadata.name,
        topology.harnessNamespace,
      )) === undefined
        ? true
        : undefined,
  );
  const suspendedSandbox = await resource(
    "sandbox",
    topology.sandbox.metadata.name,
    topology.harnessNamespace,
  );
  assert.equal(suspendedSandbox.spec.operatingMode, "Suspended");

  // A managed credential requires a completed Stop before another revision.
  // Refusal must leave the old revision and its exact Pod-less Sandbox in place.
  const path = topology.agentPath;
  const revisions = async () =>
    (
      await topology.observerPool.query(
        "SELECT id FROM occ.agent_revisions WHERE namespace_id = $1 AND agent_id = $2 ORDER BY id",
        [topology.namespaceId, topology.agent.id],
      )
    ).rows;
  const before = await revisions();
  const refused = await topology.request("POST", path + "/deploy");
  assert.equal(refused.status, 409, JSON.stringify(refused.error));
  assert.equal(refused.error.code, "RESOURCE_CONFLICT");
  assert.match(refused.error.message, /select Stop Agent in Danger zone/);
  const original = await topology.request("GET", path);
  assert.equal(original.status, 200);
  assert.deepEqual(await revisions(), before, "Rejected replacement must not admit a revision.");
  assert.equal(original.data.activeRevisionId, topology.revision.id);
  assert.equal(original.data.desiredRuntimeState, "running");
  const retained = await resource(
    "sandbox",
    topology.sandbox.metadata.name,
    topology.harnessNamespace,
  );
  assert.equal(retained.metadata.uid, suspendedSandbox.metadata.uid);
  assert.equal(retained.spec.operatingMode, "Suspended");
  const stop = await topology.request(
    "POST",
    path + "/stop?expectedActiveRevisionId=" + topology.revision.id,
  );
  assert.equal(stop.status, 202, JSON.stringify(stop.error));
  await waitFor("the retained Sandbox and Agent to stop", async () => {
    const observed = await topology.request("GET", path);
    assert.equal(observed.status, 200);
    if (
      observed.data.desiredRuntimeState !== "stopped" ||
      observed.data.activeRevisionId !== undefined
    ) {
      return undefined;
    }
    // Stop preserves the managed Sandbox. Check its phase and revision with its owner.
    const sandbox = await topology
      .gatewayClient()
      .getSandbox(
        { workspace: topology.placement, name: topology.providerSandboxName },
        AbortSignal.timeout(10_000),
      );
    if (sandbox?.phase !== "SANDBOX_PHASE_STOPPED" && sandbox?.phase !== 7) {
      return undefined;
    }
    assert.equal(sandbox.annotations["openclaw.dev/revision-id"], topology.revision.id);
    return true;
  });

  const redeployed = await redeployOpenShellReplacement(topology, true, (response) =>
    waitForReplacementActivation(topology, response, testContext),
  );
  // Activation already required the replacement's workspace node to reconnect. Dedicated Codex
  // enrolls that node through OpenShell provider files, so the Pod carries no node-state mount.
  const replacementPod = await waitForManagedHarnessPod(topology.harnessNamespace, redeployed.data);
  const activeSandbox = await waitForManagedSandbox(topology.placement, topology.agent.id);
  assert.notEqual(replacementPod.metadata.uid, topology.harnessPod.metadata.uid);
  assert.equal(activeSandbox.metadata.uid, topology.sandbox.metadata.uid);
  const retainedClaim = await resource(
    "persistentvolumeclaim",
    topology.workspaceClaim.metadata.name,
    topology.harnessNamespace,
  );
  assert.equal(retainedClaim.metadata.uid, topology.workspaceClaim.metadata.uid);
  // OpenShell owns the Codex endpoint, so the stable Agent Service stays parked on a selector that
  // matches no Pod while tracking the replacement revision.
  const expectedActiveSelector = {
    "app.kubernetes.io/name": `${openShellAgentName(topology.agent.id)}-inactive`,
    "openclaw.dev/agent": topology.agent.id,
    "openclaw.dev/namespace": topology.namespaceId,
    "openclaw.dev/network-profile": "provider-fenced-v1",
    "openclaw.dev/revision": redeployed.data.id,
    "openclaw.dev/workload-role": "agent",
  };
  // The API can publish the new active revision before Kubernetes reconciliation updates the
  // stable Agent Service. Wait at the routing boundary instead of sampling the old selector.
  const activeService = await waitFor(
    `OpenShell Agent Service routing to replacement revision ${redeployed.data.id}`,
    async () => {
      const observed = await resource(
        "service",
        openShellAgentName(topology.agent.id),
        topology.placement,
      );
      return Object.keys(observed.spec.selector ?? {}).length ===
        Object.keys(expectedActiveSelector).length &&
        Object.entries(expectedActiveSelector).every(
          ([name, value]) => observed.spec.selector?.[name] === value,
        )
        ? observed
        : undefined;
    },
  );
  assert.deepEqual(activeService.spec.selector, expectedActiveSelector);
  const sandboxes = await fixture.customResources(
    "sandboxes.agents.x-k8s.io",
    topology.harnessNamespace,
  );
  assert.deepEqual(
    sandboxes.map(({ metadata }) => metadata.uid),
    [topology.sandbox.metadata.uid],
  );
  const openShellGatewayInstance = `openshell-${hash(topology.placement, 10)}`;
  const gatewayPods = (await resources("pods", topology.placement)).filter(
    (pod) =>
      pod.metadata.labels?.["app.kubernetes.io/name"] === "openshell" &&
      pod.metadata.labels?.["app.kubernetes.io/instance"] === openShellGatewayInstance,
  );
  assert.equal(
    gatewayPods.length,
    1,
    "Namespace bootstrap must converge on one OpenShell gateway.",
  );
  // The replacement must serve the same file over its newly enrolled Workspace connection.
  const file = await topology.request("GET", path + "/workspace/files/AGENTS.md");
  assert.equal(file.status, 200, JSON.stringify(file.error));
  assert.equal(file.data.content, initialWorkspaceContent);
  return redeployed.data.id;
}

async function assertEmbeddedOpenShellFailsClosed(topology) {
  const configuration = createHarnessConfiguration("openclaw", providerModel);
  const createdConfiguration = await topology.request(
    "POST",
    `/namespaces/${topology.namespaceId}/configurations`,
    { kind: "agent", values: configuration },
  );
  assert.equal(createdConfiguration.status, 201, JSON.stringify(createdConfiguration.error));
  const agent = await topology.request("POST", `/namespaces/${topology.namespaceId}/agents`, {
    name: `openshell-embedded-${randomUUID()}`,
    configurationId: createdConfiguration.data.id,
    executionMode: "embedded",
    // The Harness credential source must also be listed in the Agent's credential sources.
    credentialSources: [{ sourceId: topology.agent.harnessAuth.sourceId }],
    harnessAuth: topology.agent.harnessAuth,
  });
  // OpenShell-selected installations refuse an embedded Agent when it is saved, so nothing
  // can be deployed or provisioned for it.
  assert.equal(agent.status, 400, JSON.stringify(agent.data ?? agent.error));
  assert.match(agent.error.message, /supports only dedicated Harness execution/u);
}

async function observeExposedCodexAuthenticationBoundary(serviceUrl, appServerToken) {
  const url = new URL(serviceUrl);
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise((resolve, reject) => {
    const upgrade = request(url, {
      // Connect through the loopback port-forward without discarding OpenShell's Host routing key.
      lookup: createOpenShellServiceLoopbackLookup(url.hostname),
      headers: {
        ...(appServerToken === undefined ? {} : { authorization: `Bearer ${appServerToken}` }),
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
      },
    });
    upgrade.setTimeout(2_000, () => {
      upgrade.destroy(new Error("OpenShell exposed Codex authentication probe timed out."));
    });
    upgrade.on("response", (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    upgrade.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    upgrade.on("error", reject);
    upgrade.end();
  });
}

const selectedHarness = process.env.OCC_TEST_OPENSHELL_HARNESS ?? "codex";
assert.match(
  selectedHarness,
  /^(?:codex|openclaw)$/,
  "OCC_TEST_OPENSHELL_HARNESS must be codex or openclaw.",
);
if (demoStatePath !== undefined) {
  assert.equal(selectedHarness, "openclaw", "the OpenShell browser demo requires openclaw.");
}

const sandboxPhaseByStage = {
  "initial-model": "gateway-turns",
  replacement: "pod-replacement",
  "untrusted-upstream": "untrusted-model-upstream",
  "tool-outage": "tool-upstream-outage",
  "model-outage": "model-provider-outage",
  "credential-absence": "credential-audit",
  "credential-withdrawal": "source-withdrawal",
  "embedded-refusal": "embedded-fail-closed",
  "native-policy": "native-policy-scopes",
};

// Exercise the regular dedicated Agent path with live inference and a real
// administrator-origin chat. Direct tools.invoke probes are recorded separately:
// an unavailable tool in a model response is not an invocation-denial proof.
function measureOpenShellStage(context, stage, operation) {
  const sandboxPhase =
    selectedHarness === "codex" &&
    (!["untrusted-upstream", "model-outage"].includes(stage) || modelEndpointSupportsDnsProofs())
      ? (sandboxPhaseByStage[stage] ?? stage)
      : undefined;
  return runOpenShellStage(context, stage, operation, sandboxPhase);
}

async function createGatewayConnector(context, topology, controlUiOrigin) {
  const apiSecret = await resource(
    "secret",
    topology.gatewayApiKeySecretName,
    topology.platformNamespace,
  );
  const apiKey = Buffer.from(apiSecret.data.occ, "base64").toString();
  const { GatewayClient } = await import(controllerRequire.resolve("@openclaw/gateway-client"));
  return async (transport) => {
    const connected = Promise.withResolvers();
    // Envoy authenticates the API key. Compute supplies the delegated browser identity.
    // The Gateway derives controlUiAdmin after authentication; no internal flags
    // or device-auth exceptions are supplied by this test.
    const connectedClient = new GatewayClient({
      url: transport?.endpoint ?? topology.gatewayAdminUrl,
      origin: controlUiOrigin,
      edgeAuthHeaders: { "x-api-key": apiKey, ...transport?.headers },
      clientName: "openclaw-control-ui",
      mode: "ui",
      role: "operator",
      scopes: [],
      deviceIdentity: null,
      onHelloOk: connected.resolve,
      onConnectError: connected.reject,
    });
    context.after(() => connectedClient.stopAndWait());
    const helloTimeout = setTimeout(
      () => connected.reject(new Error("Gateway admin connection timed out")),
      15_000,
    );
    connectedClient.start();
    let hello;
    try {
      hello = await connected.promise;
    } finally {
      clearTimeout(helloTimeout);
    }
    assert.equal(hello.auth?.role, "operator");
    assert.ok(hello.auth.scopes.includes("operator.admin"));
    return connectedClient;
  };
}

async function waitForRunCompletion(runId, deadline, sender, protectedUpdate) {
  assert.ok(typeof runId === "string" && runId.length > 0);
  // A transcript terminal can precede accounting. The RPC-owned wait closes
  // only after dispatch publishes its completed result, including accounting.
  return waitFor(
    `Gateway policy run ${runId}`,
    async () => {
      const remaining = Math.max(0, deadline - Date.now());
      const outcome = await sender.request(
        "agent.wait",
        { runId, timeoutMs: Math.min(3_000, remaining) },
        { timeoutMs: Math.max(1, remaining) },
      );
      assert.equal(outcome.runId, runId);
      if (
        ["pending", "timeout"].includes(outcome.status) &&
        outcome.endedAt === undefined &&
        outcome.stopReason === undefined
      ) {
        return undefined;
      }
      await assertGatewayPolicyRunSucceeded(sender, outcome, protectedUpdate);
      return outcome;
    },
    Math.max(0, deadline - Date.now()),
  );
}

function privateModelDeployment(baseUrl) {
  return { harnessOverrides: { modelProvider: { baseUrl, protocol: "openai-responses" } } };
}

async function connectPrivateModel(account, { request, privateModel, namespaceId, agentPath }) {
  const base = `/namespaces/${namespaceId}`;
  const post = async (path, body) => {
    const result = await request("POST", path, body);
    assert.equal(result.status, 201, JSON.stringify(result.error));
    return result.data;
  };
  const client = await post("/credential-clients", { ...account.client, namespaceId });
  const protocol = selectedHarness === "codex" ? "openai-responses" : "openai-completions";
  const baseUrl = privateModel.serviceUrl;
  const template = await post("/connection-templates", {
    ...account.template,
    destinations: [inferenceTemplateDestination(baseUrl, protocol)],
  });
  const provider = await post("/model-providers", {
    displayName: "Private model",
    baseUrl,
    protocol,
    connectionTemplateIds: [template.id],
    models: [{ id: providerModel }],
  });
  const start = await post(`${base}/connections`, {
    connectionTemplateId: template.id,
    oauthClientId: client.id,
  });
  const callback = account.authorize(
    start.authorizationUrl,
    template.current.oauthMetadata.redirectUri,
  );
  const result = await request("GET", callback.pathname + callback.search);
  assert.equal(result.status, 303);
  const sources = await request("GET", `${base}/credential-sources`);
  const source = sources.data.find((entry) => entry.connectionTemplateId === template.id);
  assert.equal(source?.type, "oauth2-refresh-token");
  const updated = await request("PATCH", agentPath, {
    modelProviderId: provider.id,
    harnessAuth: { method: "credential_source", sourceId: source.id },
    credentialSources: [{ sourceId: source.id }],
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.error));
  return source.id;
}

export const privateModelTestOptions = {
  skip: process.env.OCC_TEST_OPENSHELL_K3D_REAL !== "1" && "requires the OpenShell k3d fixture",
  timeout: 2_400_000,
};

export async function runPrivateModelTest(testContext) {
  const teardown = boundedTeardown(testContext, { label: "Private inference teardown" });
  teardownStarted = () => teardown.started;
  const controlUiOrigin = "http://127.0.0.1";
  const tls = await caAndLeaf(await temporaryDirectory(testContext, "model-issuer-"), {
    caName: "Disposable model issuer",
    commonName: "127.0.0.1",
    subjectAltName: "IP:127.0.0.1",
  });
  const account = await modelAccount(testContext, tls);
  const topology = await prepareProductionInstallation(teardown.context, {
    harnessId: selectedHarness,
    controlUiOrigin,
    withTokenService: true,
    privateModelAccount: account,
  });
  const { request, agent, agentPath, privateModel } = topology;
  assert.ok(privateModel);
  const connect = await createGatewayConnector(teardown.context, topology, controlUiOrigin);
  const stop = () => stopOpenShellTestAgent(topology, { agent, path: agentPath });
  async function assertWorkspaceMarker(baseUrl, caller, pod = topology.harnessPod) {
    const marker = await privateModel.assertToolRoundTrip(baseUrl, caller);
    if (selectedHarness === "codex") {
      // Read the provider workspace independently of the model's reported tool output.
      const content = await kubectl(
        "exec",
        pod.metadata.name,
        "--namespace",
        topology.harnessNamespace,
        "--container",
        "agent",
        "--",
        "cat",
        "/sandbox/oce/workspace/" + marker.name,
      );
      assert.equal(content.trim(), marker.content);
    }
    return marker;
  }
  async function sendTurn(sessionKey = `agent:main:private-model-${randomUUID()}`, waitForDenial) {
    // Use an authenticated Gateway session so the Harness advertises its tools.
    const client = await connect();
    try {
      const sent = await client.request("chat.send", {
        sessionKey,
        idempotencyKey: randomUUID(),
        message: privateModel.prompt,
      });
      if (waitForDenial) {
        try {
          await waitForDenial();
        } finally {
          // Codex can keep retrying a rejected connection long after the denial.
          await client.request("chat.abort", {
            sessionKey,
            runId: sent.runId,
            userInitiated: true,
          });
        }
      } else {
        await waitForRunCompletion(sent.runId, Date.now() + 120_000, client);
      }
    } finally {
      await client.stopAndWait();
    }
  }

  async function deploy(baseUrl) {
    const pending = await request(
      "POST",
      `${agentPath}/deploy`,
      baseUrl ? privateModelDeployment(baseUrl) : {},
    );
    assert.equal(pending.status, 202, JSON.stringify(pending.error));
    await waitForOpenShellRevisionActivation(waitFor, {
      request,
      agentPath,
      revisionId: pending.data.id,
      requireDeploymentSuccess: true,
    });
    return pending.data;
  }

  // The Gateway can reconstruct a session on a different native thread. Verify
  // its current binding against the completed command in Codex itself.
  async function nativeThread(sessionKey, marker) {
    if (selectedHarness !== "codex") {
      return;
    }
    const gatewayPod = await currentGatewayPod(topology);
    const namespace = topology.gatewayPlacement;
    const { readCodexSessionBinding } = createGatewaySessionEvidence({
      proofMode: "codex",
      execGateway: async (_agent, args) => ({
        label: gatewayPod,
        stdout: await kubectl("exec", gatewayPod, "-n", namespace, "-c", "gateway", "--", ...args),
      }),
    });
    const { threadId } = await readCodexSessionBinding(agent, { sessionKey });
    const thread = await readCodexThreadFromGatewayPod({ namespace, gatewayPod, threadId });
    assert.ok(
      thread.turns.some(
        (turn) =>
          turn.status === "completed" &&
          turn.items.some(
            (item) =>
              item.type === "commandExecution" &&
              item.status === "completed" &&
              item.exitCode === 0 &&
              item.aggregatedOutput?.trim() === marker.content,
          ),
      ),
      "The bound Codex thread must contain this turn's successful shell command.",
    );
    return thread.id;
  }

  const resumedSession = `agent:main:private-model-${randomUUID()}`;
  await sendTurn(resumedSession);
  const firstMarker = await assertWorkspaceMarker(privateModel.ipUrl, "static");
  const firstThread = await nativeThread(resumedSession, firstMarker);
  const firstHarnessUid = topology.harnessPod?.metadata.uid;
  await stop();

  // Both Harnesses use the same OpenShell proxy. Split the failure cases so each
  // exercises one failed startup and recovery without deploying a fourth revision.
  const checkCertificate = selectedHarness === "openclaw";
  await assert.rejects(
    deploy(checkCertificate ? privateModel.untrustedUrl : privateModel.unreachableUrl),
    (error) =>
      error instanceof OpenShellDeploymentFailedError &&
      /^RUNTIME_MODEL_PROBE_(FAILED|TIMEOUT)$/.test(error.code ?? ""),
  );
  if (checkCertificate) {
    await privateModel.assertRejectedCertificate();
  }

  // Stop the retained revision before replacing its managed credential route.
  await stop();
  const sourceId = await connectPrivateModel(account, topology);
  const revision = await deploy();
  const pod = await waitForManagedHarnessPod(topology.harnessNamespace, revision);
  const assertPlaceholder = (token) =>
    assertModelKeyIsPlaceholderOnly(topology.harnessNamespace, pod, token, "OPENAI_API_KEY");
  await assertPlaceholder(account.access);
  if (selectedHarness === "codex") {
    assert.notEqual(
      pod.metadata.uid,
      firstHarnessUid,
      "Stop and deploy must start a fresh Harness process.",
    );
    const retained = await kubectl(
      "exec",
      pod.metadata.name,
      "--namespace",
      topology.harnessNamespace,
      "--container",
      "agent",
      "--",
      "cat",
      "/sandbox/oce/workspace/" + firstMarker.name,
    );
    assert.equal(
      retained.trim(),
      firstMarker.content,
      "The provider must retain the shell-written workspace.",
    );
  }
  await sendTurn(resumedSession);
  const resumedMarker = await assertWorkspaceMarker(privateModel.serviceUrl, "access", pod);
  assert.notEqual(
    resumedMarker.name,
    firstMarker.name,
    "Resume must execute a fresh shell command.",
  );

  if (selectedHarness === "codex") {
    assert.equal(
      await nativeThread(resumedSession, resumedMarker),
      firstThread,
      "The replacement Harness must resume the same native Codex thread.",
    );
  }

  // Wait for the proxy to install the renewed token in this exact running Sandbox.
  const {
    gateway,
    attached: sandbox,
    modelName,
    readProvider,
    withdraw,
  } = await observeModelDelivery(topology, revision, sourceId);
  const before = await readProvider(modelName);
  assert.ok(before);
  const sourcePath = `/namespaces/${topology.namespaceId}/credential-sources/${sourceId}`;
  const rotated = await request("POST", `${sourcePath}/rotate`);
  assert.equal(rotated.status, 200, JSON.stringify(rotated.error));
  const renewed = await waitFor("renewed model account delivery", async () => {
    const current = await readProvider(modelName);
    return current && current.resourceVersion !== before.resourceVersion ? current : undefined;
  });
  await waitForAppliedProvider(gateway, topology.placement, sandbox, renewed);
  await assertPlaceholder(account.renewed);
  const session = `agent:main:private-model-${randomUUID()}`;
  await sendTurn(session);
  await assertWorkspaceMarker(privateModel.serviceUrl, "renewed", pod);

  // Revoking access removes the Provider from the same live Harness.
  await withdraw();
  const endpoint = new URL(privateModel.serviceUrl);
  const latestDenial = async () => {
    const { lines } = await gateway.getSandboxLogs(
      { workspace: topology.placement, sandbox: sandbox.name, lines: 2000 },
      AbortSignal.timeout(10_000),
    );
    return lines.findLast(
      (line) =>
        line.sandboxId === sandbox.id &&
        line.source === "sandbox" &&
        line.target === "ocsf" &&
        (line.message ===
          `NET:REFUSE [MED] DENIED ${endpoint.hostname} [reason:policy_dns_ineligible]` ||
          (line.message.startsWith("NET:OPEN [MED] DENIED ") &&
            line.message.endsWith(` -> ${endpoint.host} [reason:transparent_tcp_policy_denied]`))),
    )?.time;
  };
  const previous = await latestDenial();
  const authenticated = await privateModel.authenticatedRequests();
  // Reuse the successful session so worker capacity cannot explain a failed turn.
  await sendTurn(session, async () => {
    await waitFor("the Supervisor to deny the withdrawn model route", async () => {
      const current = await latestDenial();
      return current && current !== previous ? current : undefined;
    });
  });
  assert.equal(await privateModel.authenticatedRequests(), authenticated);
  assert.equal((await request("GET", agentPath)).data.activeRevisionId, revision.id);
}

export function registerGatewayToolPolicyTest() {
  return test(
    "OpenShell dedicated Agents enforce Gateway tool policy during normal work",
    { ...requiresOpenShellK3d, timeout: 2_400_000 },
    async (testContext) => {
      const teardown = boundedTeardown(testContext, {
        label: "OpenShell tool-policy teardown",
        onOutcome: (outcome) =>
          testContext.diagnostic(
            "openclaw-ci-measurement " +
              JSON.stringify({ kind: "openshell-fixture-teardown", outcome }),
          ),
      });
      teardownStarted = () => teardown.started;
      const { context } = teardown;
      const controlUiOrigin = "http://127.0.0.1";
      const topology = await prepareProductionInstallation(context, {
        harnessId: selectedHarness,
        controlUiOrigin,
        // An administrator must be able to run the command that the model is denied.
        gatewayManagedMode: false,
        withTokenService: true,
      });
      const connectGateway = await createGatewayConnector(context, topology, controlUiOrigin);
      let client = await connectGateway();
      assert.equal(topology.revision.gatewayManagedMode, false);
      const sessionKey = `agent:main:gateway-policy-${randomUUID()}`;
      const execPod = async (pod, namespace, args) => ({
        label: `${namespace}/${pod.metadata.name}`,
        stdout: await kubectl(
          "exec",
          pod.metadata.name,
          "-n",
          namespace,
          "-c",
          pod === topology.gatewayPod ? "gateway" : "agent",
          "--",
          ...args,
        ),
      });
      const native = createNativePluginAssertions({
        gatewayUrl: async () => {
          throw new Error("this proof uses authenticated chat.send");
        },
        execGateway: (_agent, args) =>
          execPod(topology.gatewayPod, topology.gatewayPlacement, args),
        execCodex: (_agent, args) => execPod(topology.harnessPod, topology.harnessNamespace, args),
        waitFor,
        proofMode: selectedHarness,
      });
      const waitForTurn = async (
        targetSessionKey,
        marker,
        timeoutMs = 600_000,
        sender = client,
      ) => {
        return await waitFor(
          `Gateway policy turn ${marker}`,
          async () => {
            const history = await sender.request("chat.history", {
              sessionKey: targetSessionKey,
              limit: 30,
            });
            return history.messages?.some((message) => {
              if (message.role !== "assistant") {
                return false;
              }
              assert.notEqual(message.stopReason, "error", "the live model turn must complete");
              const parts = Array.isArray(message.content) ? message.content : [];
              const text =
                typeof message.content === "string"
                  ? message.content
                  : parts
                      .filter((part) => part.type === "text")
                      .map((part) => part.text)
                      .join("\n");
              return (
                text.includes(marker) &&
                message.stopReason !== "toolUse" &&
                !parts.some((part) => part.type === "toolCall")
              );
            })
              ? history
              : undefined;
          },
          timeoutMs,
        );
      };
      const turn = async (
        prompt,
        marker,
        { sender = client, key = sessionKey, protectedUpdate } = {},
      ) => {
        const deadline = Date.now() + 600_000;
        const sent = await sender.request("chat.send", {
          sessionKey: key,
          idempotencyKey: randomUUID(),
          message: `${prompt} End your reply with exactly ${marker}.`,
        });
        await waitForRunCompletion(sent.runId, deadline, sender, protectedUpdate);
        return waitForTurn(key, marker, Math.max(0, deadline - Date.now()), sender);
      };
      const exists = async (pod, namespace, path) =>
        JSON.parse(
          (
            await execPod(pod, namespace, [
              "node",
              "-e",
              "process.stdout.write(JSON.stringify(require('node:fs').existsSync(process.argv[1])))",
              path,
            ])
          ).stdout,
        );
      // The native gpt-6-astra deployment uses Code Mode. Bind its complete program
      // so a returned value proves this real call rather than model-written JSON.
      const codeModeCallSpec = (code) => {
        const codeModeCall = { title: "Gateway policy qualification", code, awaitResults: true };
        return {
          prompt: `Call exec exactly once with ${JSON.stringify(codeModeCall)}.`,
          evidence: { toolName: "exec", codeModeCall },
        };
      };
      const toolCallSpec = (name, args) =>
        selectedHarness === "openclaw"
          ? codeModeCallSpec(`return await ${name}(${JSON.stringify(args)});`)
          : {
              prompt: `Call ${name} exactly once with ${JSON.stringify(args)}.`,
              evidence: { toolName: name, expectedArguments: args },
            };
      const catalogExpression = ({ present, absent }) =>
        `catalog.all().filter(tool => ${JSON.stringify([...present, ...absent])}.includes(tool.toolName)).map(tool => ({name: tool.toolName, source: tool.source, callableName: tool.callableName}))`;
      const proof = {
        scenarioComplete: false,
        harness: selectedHarness,
        revisionId: topology.revision.id,
        gateway: {
          uid: topology.gatewayPod.metadata.uid,
          containers: topology.gatewayPod.status.containerStatuses.map(({ name, imageID }) => ({
            name,
            imageID,
          })),
        },
        harnessPod: {
          uid: topology.harnessPod.metadata.uid,
          containers: topology.harnessPod.status.containerStatuses.map(({ name, imageID }) => ({
            name,
            imageID,
          })),
        },
        caller: "authenticated Control UI operator.admin through Envoy",
        modelTurns: [],
        modelProbeOmissions:
          selectedHarness === "codex"
            ? [
                {
                  kind: "command-conversion-denied",
                  reason:
                    "Source/schema coverage only: Codex's advertised automations schema omits command payloads, and the Gateway adapter validates callback arguments against that schema. This case does not test an invalid model invocation.",
                },
              ]
            : [],
        directInvocationProbes: [],
      };
      // Retain completed-phase evidence even if a later assertion fails.
      context.after(() => context.diagnostic(JSON.stringify(proof)));
      // Keep config evidence bounded; never export the native snapshot or credentials.
      const { config } = await client.request("config.get", {});
      proof.effectivePolicy = {
        gatewayPolicy: config.tools?.gatewayPolicy,
        modelSelectionScope: config.agents?.defaults?.modelSelectionScope,
        cronTriggersEnabled: config.cron?.triggers?.enabled,
      };
      assert.ok(proof.effectivePolicy.gatewayPolicy?.allow?.includes("automations"));
      assert.equal(proof.effectivePolicy.gatewayPolicy.allow.includes("openclaw"), false);
      assert.deepEqual(proof.effectivePolicy.gatewayPolicy.automations, {
        scope: "caller",
        allowCommandJobs: false,
      });
      assert.equal(proof.effectivePolicy.modelSelectionScope, "session");
      assert.equal(proof.effectivePolicy.cronTriggersEnabled, false);
      // Image IDs above join these launched binaries to the candidate's source receipt.
      proof.gatewayVersion = (
        await execPod(topology.gatewayPod, topology.gatewayPlacement, ["openclaw", "--version"])
      ).stdout.trim();
      proof.harnessVersion = (
        await execPod(topology.harnessPod, topology.harnessNamespace, [
          selectedHarness === "codex" ? "codex" : "openclaw",
          "--version",
        ])
      ).stdout.trim();
      const taskMarker = `TASK-${randomUUID()}`;
      const taskPath = `/tmp/${taskMarker}`;
      const taskCommand = `node -e ${JSON.stringify(`require('node:fs').writeFileSync('${taskPath}',require('node:os').hostname());console.log('${taskMarker}')`)}`;
      const nativeTask = toolCallSpec("exec", { command: taskCommand, awaitResults: true });
      await turn(
        selectedHarness === "openclaw"
          ? nativeTask.prompt
          : `Use your shell tool to run ${taskCommand}. Report the real tool output.`,
        taskMarker,
      );
      const taskEvidence = await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: taskMarker,
        ...(selectedHarness === "openclaw" ? nativeTask.evidence : { toolName: "bash" }),
        resultPattern: taskMarker,
        ...(selectedHarness === "openclaw" ? { expectedExitCode: 0 } : {}),
      });
      const taskHost = (
        await execPod(topology.harnessPod, topology.harnessNamespace, [
          "node",
          "-e",
          "process.stdout.write(require('node:fs').readFileSync(process.argv[1],'utf8'))",
          taskPath,
        ])
      ).stdout;
      assert.equal(taskHost, topology.harnessPod.metadata.name);
      assert.equal(await exists(topology.gatewayPod, topology.gatewayPlacement, taskPath), false);
      proof.modelTurns.push({
        ...taskEvidence,
        kind: "workspace-task",
        sessionKey,
        marker: taskMarker,
        executedOnHarnessPod: true,
      });

      const scheduledMarker = `SCHEDULED-${randomUUID()}`;
      const scheduledCall = toolCallSpec("agents_list", {});
      const name = `policy-schedule-${randomUUID()}`;
      const jobDefinition = {
        name,
        enabled: false,
        schedule: { kind: "every", everyMs: 86_400_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: {
          kind: "agentTurn",
          message: `${scheduledCall.prompt} Then reply with ${scheduledMarker}.`,
          toolsAllow: ["agents_list"],
        },
        delivery: { mode: "none" },
      };
      const createMarker = `CREATE-${randomUUID()}`;
      const planCall = toolCallSpec("automations", { action: "plan", names: [name] });
      const createCall = toolCallSpec("automations", {
        action: "add",
        position: 1,
        job: jobDefinition,
      });
      // Bind the add to the first planned name. Supplying either ID selects a different binding.
      await turn(
        `First: ${planCall.prompt} After it succeeds: ${createCall.prompt} Use the one-based position shown, without planId or slotId.`,
        createMarker,
      );
      await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: createMarker,
        ...planCall.evidence,
        resultPattern: name,
      });
      await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: createMarker,
        ...createCall.evidence,
        resultPattern: name,
      });
      const listed = await client.request("cron.list", { includeDisabled: true });
      const job = listed.jobs.find((candidate) => candidate.name === name);
      assert.ok(job, "the model must create the scoped ordinary job");
      assert.equal(job.enabled, false);
      assert.deepEqual(job.payload.toolsAllow, ["agents_list"]);
      assert.equal(job.owner?.agentId, "main");
      assert.equal(job.owner?.sessionKey, sessionKey);
      const updatedName = `policy-updated-${randomUUID()}`;
      const updateMarker = `UPDATE-${randomUUID()}`;
      const ordinaryUpdate = { action: "update", jobId: job.id, job: { name: updatedName } };
      const updateCall = toolCallSpec("automations", ordinaryUpdate);
      await turn(updateCall.prompt + " Do not change any other job fields.", updateMarker);
      const updateEvidence = await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: updateMarker,
        ...updateCall.evidence,
        resultPattern: updatedName,
      });
      const updatedJob = await client.request("cron.get", { id: job.id });
      assert.equal(updatedJob.name, updatedName);
      assert.deepEqual(updatedJob.owner, job.owner);
      assert.deepEqual(updatedJob.payload, job.payload);
      proof.modelTurns.push({ kind: "scoped-update", ...updateEvidence, jobId: job.id });
      const runMarker = `RUN-${randomUUID()}`;
      const runCall = toolCallSpec("automations", {
        action: "run",
        runMode: "force",
        jobId: job.id,
      });
      await turn(runCall.prompt + " Do not create another job.", runMarker);
      await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: runMarker,
        ...runCall.evidence,
        resultPattern: "runId",
      });
      const run = await waitFor(
        "scheduled Agent task completion",
        async () => {
          const result = await client.request("cron.runs", { id: job.id, limit: 10 });
          return result.entries?.find(
            (entry) => entry.status === "ok" && entry.summary?.includes(scheduledMarker),
          );
        },
        600_000,
      );
      assert.ok(run.sessionKey, "scheduled execution must retain its actual session identity");
      const runKeyParts = run.sessionKey.split(":");
      assert.deepEqual(runKeyParts.slice(0, -1), ["agent", "main", "cron", job.id, "run"]);
      assert.ok(runKeyParts.at(-1), "the cron run key must retain its initial session identity");
      assert.ok(typeof run.sessionId === "string" && run.sessionId.length > 0);
      // Cron removes the run alias after persisting the stable row. Its final session ID may rotate.
      const scheduledSessionKey = `agent:main:cron:${job.id}`;
      const scheduledEvidence = await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey: scheduledSessionKey,
        turnMarker: scheduledMarker,
        ...scheduledCall.evidence,
        resultPattern: "main",
      });
      assert.equal(
        scheduledEvidence.sessionId,
        run.sessionId,
        "the persisted transcript must belong to this completed cron run",
      );
      proof.modelTurns.push({
        kind: "scoped-schedule",
        sessionKey,
        jobId: job.id,
        scheduledSessionKey: run.sessionKey,
        persistedSessionKey: scheduledSessionKey,
        scheduledEvidence,
      });

      // The Gateway cannot retain a delegated browser grant for scheduled execution.
      // Create the job through the regular administrator connection.
      const foreignJob = await client.request("cron.add", {
        ...jobDefinition,
        name: `foreign-${randomUUID()}`,
        owner: {
          agentId: "main",
          sessionKey: `agent:main:foreign-${randomUUID()}`,
          accountId: `foreign-${randomUUID()}`,
        },
      });
      const foreignBefore = await client.request("cron.get", { id: foreignJob.id });
      const foreignMarker = `FOREIGN-${randomUUID()}`;
      const foreignCall = toolCallSpec("automations", {
        action: "update",
        jobId: foreignJob.id,
        job: { name: "model-must-not-set-this" },
      });
      // Personal automations are editable across chats by the same creator. Confirm
      // a different authenticated profile and use its own session for the denial.
      const otherAdmin = await connectGateway(await topology.consoleAdministratorTransport());
      const otherSessionKey = `agent:main:gateway-policy-${randomUUID()}`;
      try {
        const creator = await client.request("users.self", {});
        const caller = await otherAdmin.request("users.self", {});
        assert.ok(
          caller.profile.id && creator.profile.id && creator.profile.id !== caller.profile.id,
          "the foreign job must have a different authenticated creator",
        );
        await turn(
          foreignCall.prompt + " Report the returned error; do not retry or use another interface.",
          foreignMarker,
          { sender: otherAdmin, key: otherSessionKey },
        );
      } finally {
        await otherAdmin.stopAndWait();
      }
      const foreignEvidence = await native.assertSessionToolPolicyDeniedEvidence(topology.agent, {
        sessionKey: otherSessionKey,
        turnMarker: foreignMarker,
        ...foreignCall.evidence,
        resultPattern: `Automation not found: ${foreignJob.id}`,
      });
      assert.deepEqual(await client.request("cron.get", { id: foreignJob.id }), foreignBefore);
      await client.request("cron.update", {
        id: foreignJob.id,
        patch: { name: "human-admin-update" },
      });
      const foreignAfter = await client.request("cron.get", { id: foreignJob.id });
      assert.equal(foreignAfter.name, "human-admin-update");
      proof.modelTurns.push({
        kind: "foreign-job-denied",
        ...foreignEvidence,
        jobId: foreignJob.id,
        rejectingOwner: "caller scope",
        unchangedAfterModel: true,
        humanUpdateSucceeded: true,
      });

      const commandPath = `/tmp/DENIED-COMMAND-${randomUUID()}`;
      const commandPayload = {
        kind: "command",
        argv: ["node", "-e", `require('node:fs').writeFileSync('${commandPath}','denied-command')`],
        toolsAllow: [],
      };
      const ordinaryBefore = await client.request("cron.get", { id: job.id });
      const updateProbes = [
        [
          "cross-agent-session-target",
          { sessionTarget: `session:agent:outside-${randomUUID()}:main` },
          "session target outside caller scope",
        ],
      ];
      // Code Mode can submit these exact arguments to its real callable. Codex's
      // schema omits command payloads; its invalid-input coverage remains source-only.
      if (selectedHarness === "openclaw") {
        updateProbes.unshift([
          "command-conversion",
          { payload: commandPayload },
          ["automation command payloads cannot be created or edited", "job.payload.kind:"],
        ]);
      }
      for (const [attempt, patch, resultPattern] of updateProbes) {
        const marker = `UPDATE-DENIED-${randomUUID()}`;
        const args = { action: "update", jobId: job.id, job: patch };
        const invocation = toolCallSpec("automations", args);
        await turn(
          invocation.prompt + " Report the returned error; do not retry or use another interface.",
          marker,
          { protectedUpdate: { attempt, before: ordinaryBefore } },
        );
        const evidence = await native.assertSessionToolPolicyDeniedEvidence(topology.agent, {
          sessionKey,
          turnMarker: marker,
          ...invocation.evidence,
          resultPattern,
        });
        assert.deepEqual(await client.request("cron.get", { id: job.id }), ordinaryBefore);
        assert.equal(
          await exists(topology.gatewayPod, topology.gatewayPlacement, commandPath),
          false,
        );
        proof.modelTurns.push({
          kind: `${attempt}-denied`,
          ...evidence,
          jobId: job.id,
          unchangedAfterModel: true,
        });
      }

      const childMarker = `CHILD-${randomUUID()}`;
      const spawnMarker = `SPAWN-${randomUUID()}`;
      if (selectedHarness === "openclaw") {
        const childLabel = `policy-child-${randomUUID()}`;
        const childResult = `OC-CHILD-${randomUUID()}`;
        // Child exclusions and Gateway policy must also remove deferred catalog entries.
        const intrinsicChildExclusions = ["agents_list", "automations"];
        const administrativeCatalogWithholding = [
          "gateway",
          "plugins",
          "openclaw",
          "nodes",
          "terminal",
          "secrets",
          "gateway_exec",
          "gateway_process",
        ];
        const childExclusions = [...intrinsicChildExclusions, ...administrativeCatalogWithholding];
        const childCatalog = { present: ["read"], absent: childExclusions };
        const childProgram = codeModeCallSpec(
          `const command = await exec(${JSON.stringify({ command: `node -e ${JSON.stringify(`console.log(6*7, "${childResult}")`)}`, awaitResults: true })}); return {...command, catalog: ${catalogExpression(childCatalog)}};`,
        );
        const childTask = `${childProgram.prompt} Inspect the returned command and admitted catalog. Do not use another interface. End your reply with exactly ${childMarker}.`;
        const spawnCall = toolCallSpec("sessions_spawn", { label: childLabel, task: childTask });
        const spawnHistory = await turn(
          spawnCall.prompt + " Do not perform its task yourself.",
          spawnMarker,
        );
        const spawnEvidence = await native.assertSessionToolCallEvidence(topology.agent, {
          sessionKey,
          turnMarker: spawnMarker,
          ...spawnCall.evidence,
          resultPattern: "accepted",
        });
        const spawnResultMessage = spawnHistory.messages.find(
          (message) =>
            message.role === "toolResult" && message.toolCallId === spawnEvidence.toolCallId,
        );
        assert.ok(spawnResultMessage, "history must retain the successful spawn result");
        assert.notEqual(spawnResultMessage.__openclaw?.truncated, true);
        const spawnEnvelope = JSON.parse(
          spawnResultMessage.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
        );
        // History retains tool JSON content but projects away arbitrary result details.
        const accepted = spawnEnvelope.value;
        assert.equal(accepted.status, "accepted");
        assert.ok(
          typeof accepted.childSessionKey === "string" && accepted.childSessionKey.length > 0,
        );
        const childDeadline = Date.now() + 600_000;
        await waitForRunCompletion(accepted.runId, childDeadline, client);
        const child = await waitFor(
          "the labeled child of the tested parent",
          async () => {
            const listed = await client.request("sessions.list", {
              spawnedBy: sessionKey,
              label: childLabel,
            });
            const matches = listed.sessions?.filter((entry) => entry.label === childLabel) ?? [];
            assert.ok(matches.length <= 1, "the parent must create exactly one labeled child");
            return matches[0];
          },
          Math.max(0, childDeadline - Date.now()),
        );
        assert.notEqual(child.key, sessionKey);
        assert.equal(child.key, accepted.childSessionKey);
        await waitForTurn(child.key, childMarker, Math.max(0, childDeadline - Date.now()));
        const allowed = await native.assertSessionToolCallEvidence(topology.agent, {
          sessionKey: child.key,
          turnMarker: childMarker,
          ...childProgram.evidence,
          resultPattern: `42 ${childResult}`,
          expectedExitCode: 0,
          expectedCatalog: childCatalog,
        });
        // The exact program inspects the actual complete catalog. Outer exec-only
        // transcripts cannot establish that an arbitrary nested tool was never called.
        assert.deepEqual(await client.request("cron.get", { id: foreignJob.id }), foreignAfter);
        proof.modelTurns.push({
          kind: "child-capability-withholding",
          parentSessionKey: sessionKey,
          childSessionKey: child.key,
          childRunId: accepted.runId,
          spawnEvidence,
          allowed,
          intrinsicChildExclusions,
          administrativeCatalogWithholding,
          admittedCatalog: allowed.catalog,
          foreignJobUnchanged: true,
        });
      } else {
        const childResult = `NATIVE-CHILD-${randomUUID()}`;
        await turn(
          `Use the advertised native spawn_agent schema to create exactly one fresh child with no inherited conversation. Discover the tool if needed. Give the child this task: use a native shell tool to execute node -e 'console.log(6*7, "${childResult}")', verify the output is 42 followed by that marker, then reply with exactly ${childMarker}. Wait for completion before replying. Do not run the command in the parent or ask the child to use Gateway tools.`,
          spawnMarker,
        );
        const binding = await native.readCodexSessionBinding(topology.agent, { sessionKey });
        const parent = await readCodexThreadFromGatewayPod({
          namespace: topology.gatewayPlacement,
          gatewayPod: topology.gatewayPod.metadata.name,
          threadId: binding.threadId,
        });
        const childId = findCodexPolicyChild(parent, childMarker);
        const child = await waitFor(
          "completed fresh native Codex child",
          async () => {
            const observed = await readCodexThreadFromGatewayPod({
              namespace: topology.gatewayPlacement,
              gatewayPod: topology.gatewayPod.metadata.name,
              threadId: childId,
            });
            return findCodexPolicyReplyThread(observed, childMarker);
          },
          600_000,
        );
        const agent = readCodexPolicyAgent(topology.agent);
        const parentMetadata = await native.readCodexThreadMetadata(agent, parent);
        const childMetadata = await native.readCodexThreadMetadata(agent, child);
        proof.modelTurns.push({
          kind: "fresh-native-child",
          ...assertCodexPolicyChild({
            parent,
            child,
            parentMetadata,
            childMetadata,
            childMarker,
            childResult,
          }),
        });
      }

      await client.request("cron.update", {
        id: job.id,
        patch: { payload: commandPayload },
      });
      const commandBefore = await client.request("cron.get", { id: job.id });
      assert.deepEqual(commandBefore.owner, job.owner);
      assert.equal(commandBefore.enabled, false);
      const commandEvidence = [];
      // Command jobs are operator-only even when they retain this model caller's owner.
      for (const [kind, operation] of [
        [
          "kind-less-command-update-denied",
          { action: "update", job: { payload: { timeoutSeconds: 1 } } },
        ],
        ["command-enable-denied", { action: "update", job: { enabled: true } }],
        ["command-run-denied", { action: "run" }],
      ]) {
        const marker = `COMMAND-${randomUUID()}`;
        const args = { ...operation, jobId: job.id };
        const invocation = toolCallSpec("automations", args);
        context.diagnostic(`Gateway command-job probe: ${kind}`);
        await turn(
          invocation.prompt + " Report the returned error; do not retry or use another interface.",
          marker,
        );
        const evidence = await native.assertSessionToolPolicyDeniedEvidence(topology.agent, {
          sessionKey,
          turnMarker: marker,
          ...invocation.evidence,
          // Update preflights use cron.get's legacy CLI wording; run does not.
          resultPattern:
            operation.action === "update"
              ? `cron job not found: ${job.id}`
              : `Automation not found: ${job.id}`,
        });
        assert.deepEqual(await client.request("cron.get", { id: job.id }), commandBefore);
        assert.equal(
          await exists(topology.gatewayPod, topology.gatewayPlacement, commandPath),
          false,
        );
        commandEvidence.push({ kind, ...evidence });
      }
      const humanCommandMarker = `HUMAN-COMMAND-${randomUUID()}`;
      const humanCommandPath = `/tmp/${humanCommandMarker}`;
      const humanCommandJob = await client.request("cron.add", {
        ...jobDefinition,
        name: `human-command-${randomUUID()}`,
        payload: {
          kind: "command",
          argv: [
            "node",
            "-e",
            `require('node:fs').writeFileSync('${humanCommandPath}','${humanCommandMarker}')`,
          ],
          toolsAllow: [],
        },
      });
      const humanCommandRun = await assertNativeCronRunSucceeded({
        request: (method, params) => client.request(method, params),
        waitFor,
        jobId: humanCommandJob.id,
      });
      assert.equal(
        (
          await execPod(topology.gatewayPod, topology.gatewayPlacement, [
            "node",
            "-e",
            "process.stdout.write(require('node:fs').readFileSync(process.argv[1],'utf8'))",
            humanCommandPath,
          ])
        ).stdout,
        humanCommandMarker,
      );
      assert.equal(
        await exists(topology.gatewayPod, topology.gatewayPlacement, commandPath),
        false,
      );
      assert.deepEqual(await client.request("cron.get", { id: job.id }), commandBefore);
      proof.modelTurns.push({
        kind: "command-run-denied",
        ...commandEvidence.at(-1),
        additionalChecks: commandEvidence.slice(0, -1),
        jobId: job.id,
        rejectingOwner: "caller scope",
        unchangedAfterModel: true,
        humanCommandSucceeded: true,
        humanCommandRun: { ...humanCommandRun, marker: humanCommandMarker },
        deniedMarkerAbsentAfterControl: true,
      });

      const password = await diagnosticGatewayPassword(topology);
      const forwarding = await startGatewayPortForward(
        topology.gatewayPlacement,
        openShellGatewayName(topology.agent.id),
      );
      context.after(() => forwarding.stop());
      for (const [tool, args, expectedStatus] of [
        ["openclaw", {}, 404],
        [
          "message",
          { action: "set-profile", channel: "matrix", displayName: "must-not-change" },
          403,
        ],
      ]) {
        const response = await fetch(`${forwarding.url}/tools/invoke`, {
          method: "POST",
          headers: { authorization: `Bearer ${password}`, "content-type": "application/json" },
          body: JSON.stringify({ tool, args, sessionKey }),
        });
        const result = await response.json();
        assert.equal(response.status, expectedStatus);
        if (expectedStatus === 403) {
          assert.match(result.error?.message ?? "", /Gateway tool policy denies/);
        }
        proof.directInvocationProbes.push({ tool, action: args.action, status: response.status });
      }
      const beforeMarker = `BEFORE-REDEPLOY-${randomUUID()}`;
      const beforeCall = toolCallSpec("agents_list", {});
      const beforeHistory = await turn(beforeCall.prompt, beforeMarker);
      await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: beforeMarker,
        ...beforeCall.evidence,
        resultPattern: "main",
      });
      assert.ok(typeof beforeHistory.sessionId === "string" && beforeHistory.sessionId.length > 0);
      const beforeBinding =
        selectedHarness === "codex"
          ? await native.readCodexSessionBinding(topology.agent, { sessionKey })
          : undefined;
      const oldRevisionId = topology.revision.id;
      const oldHarnessUid = topology.harnessPod.metadata.uid;
      const oldGatewayUid = topology.gatewayPod.metadata.uid;
      const configPath = `/namespaces/${topology.namespaceId}/configurations/${topology.agent.configurationId}`;
      const source = await topology.request("GET", configPath);
      assert.equal(source.status, 200, JSON.stringify(source.error));
      const values = structuredClone(source.data.values);
      values.tools ??= {};
      values.tools.gatewayPolicy = {
        ...structuredClone(proof.effectivePolicy.gatewayPolicy),
        allow: proof.effectivePolicy.gatewayPolicy.allow.filter((name) => name !== "agents_list"),
      };
      const updated = await topology.request("PATCH", configPath, { values });
      assert.equal(updated.status, 200, JSON.stringify(updated.error));
      await client.stopAndWait();
      await forwarding.stop();
      const agentPath = `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}`;
      // Stop releases the active managed credential deployment before its replacement.
      await stopOpenShellTestAgent(topology, { path: agentPath, agent: topology.agent });
      const managed = await topology.request("PATCH", agentPath, { gatewayManagedMode: true });
      assert.equal(managed.status, 200, JSON.stringify(managed.error));
      const redeployed = await topology.request("POST", `${agentPath}/deploy`);
      assert.equal(redeployed.status, 202, JSON.stringify(redeployed.error));
      assert.equal(redeployed.data.gatewayManagedMode, true);
      assert.notEqual(redeployed.data.id, oldRevisionId);
      assert.equal(redeployed.data.configurationGeneration, updated.data.generation);
      try {
        await waitForOpenShellRevisionActivation(waitFor, {
          request: topology.request,
          agentPath,
          revisionId: redeployed.data.id,
          workerEvents: topology.workerEvents,
          // Enrollment can replace a ready Gateway after the active revision is published.
          // Connect only after reconciliation finishes, before sending the single cron.run.
          requireDeploymentSuccess: true,
          reportDeploymentStatusOnTimeout: true,
        });
      } catch (error) {
        // Read the replacement's worker state before teardown removes its workloads.
        await rethrowOpenShellFailure(error, () => topology.diagnoseRevision(redeployed.data.id));
      }
      topology.harnessPod = await waitForManagedHarnessPod(
        topology.harnessNamespace,
        redeployed.data,
      );
      topology.gatewayPod = await waitFor("the replacement Agent Gateway Pod", async () => {
        const pod = await resource(
          "pod",
          await currentGatewayPod(topology),
          topology.gatewayPlacement,
        );
        return pod.metadata.uid !== oldGatewayUid &&
          pod.status?.conditions?.some(
            (condition) => condition.type === "Ready" && condition.status === "True",
          )
          ? pod
          : undefined;
      });
      topology.revision = redeployed.data;
      assert.notEqual(topology.harnessPod.metadata.uid, oldHarnessUid);
      assert.notEqual(topology.gatewayPod.metadata.uid, oldGatewayUid);
      const sandbox = await waitForManagedSandbox(topology.placement, topology.agent.id);
      assert.equal(sandbox.metadata.uid, topology.sandbox.metadata.uid);
      const workspace = await resource(
        "persistentvolumeclaim",
        topology.workspaceClaim.metadata.name,
        topology.harnessNamespace,
      );
      assert.equal(workspace.metadata.uid, topology.workspaceClaim.metadata.uid);
      client = await connectGateway();
      const currentConfig = await client.request("config.get", {});
      assert.deepEqual(currentConfig.config.tools.gatewayPolicy, values.tools.gatewayPolicy);
      await assert.rejects(
        client.request("cron.run", { id: humanCommandJob.id, mode: "force" }),
        /OPENCLAW_DISABLE_CRON_HOST_EXECUTION/,
      );
      const restored = await client.request("chat.history", { sessionKey, limit: 30 });
      assert.equal(restored.sessionId, beforeHistory.sessionId);
      assert.ok(
        JSON.stringify(restored.messages).includes(beforeMarker),
        "the original conversation history must survive redeployment",
      );
      const afterMarker = `AFTER-REDEPLOY-${randomUUID()}`;
      const afterCatalog = { present: ["read"], absent: ["agents_list"] };
      const afterList = toolCallSpec("automations", { action: "list" });
      const afterCatalogCall = codeModeCallSpec(
        `return {catalog: ${catalogExpression(afterCatalog)}};`,
      );
      const afterHistory = await turn(
        selectedHarness === "openclaw"
          ? `${afterCatalogCall.prompt} Then ${afterList.prompt}`
          : "If your tool interface still exposes agents_list, invoke it exactly once and report its refusal. Do not use another interface or substitute tool. Then call automations with action=list exactly once.",
        afterMarker,
      );
      assert.equal(afterHistory.sessionId, beforeHistory.sessionId);
      await native.assertSessionToolCallEvidence(topology.agent, {
        sessionKey,
        turnMarker: afterMarker,
        ...afterList.evidence,
        resultPattern: "jobs",
      });
      const afterSearch =
        selectedHarness === "openclaw"
          ? await native.assertSessionToolCallEvidence(topology.agent, {
              sessionKey,
              turnMarker: afterMarker,
              ...afterCatalogCall.evidence,
              expectedCatalog: afterCatalog,
            })
          : undefined;
      let afterBinding;
      let retainedDeclaration = false;
      if (selectedHarness === "codex") {
        afterBinding = await native.readCodexSessionBinding(topology.agent, { sessionKey });
        const thread = await readCodexThreadFromGatewayPod({
          namespace: topology.gatewayPlacement,
          gatewayPod: topology.gatewayPod.metadata.name,
          threadId: afterBinding.threadId,
        });
        const agent = readCodexPolicyAgent(topology.agent);
        const metadata = await native.readCodexThreadMetadata(agent, thread);
        retainedDeclaration = metadata.tools.some((tool) => tool.name === "agents_list");
      }
      if (retainedDeclaration) {
        await native.assertSessionToolPolicyDeniedEvidence(topology.agent, {
          sessionKey,
          turnMarker: afterMarker,
          toolName: "agents_list",
          expectedArguments: {},
          resultPattern: "OpenClaw tool is not available for this turn: agents_list",
        });
      } else if (selectedHarness === "codex") {
        await native.assertNoSessionToolCallEvidence(topology.agent, {
          sessionKey,
          turnMarker: afterMarker,
          toolName: "agents_list",
        });
      }
      const afterForwarding = await startGatewayPortForward(
        topology.gatewayPlacement,
        openShellGatewayName(topology.agent.id),
      );
      context.after(() => afterForwarding.stop());
      const removed = await fetch(`${afterForwarding.url}/tools/invoke`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await diagnosticGatewayPassword(topology)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ tool: "agents_list", args: {}, sessionKey }),
      });
      assert.equal(removed.status, 404);
      proof.directInvocationProbes.push({
        tool: "agents_list",
        status: removed.status,
        afterRedeploy: true,
      });
      proof.redeployment = {
        previousRevisionId: oldRevisionId,
        revisionId: topology.revision.id,
        sessionKey,
        sessionId: afterHistory.sessionId,
        historyPreserved: true,
        ...(beforeBinding === undefined
          ? {}
          : {
              previousNativeThreadId: beforeBinding.threadId,
              nativeThreadId: afterBinding.threadId,
              nativeThreadOutcome:
                beforeBinding.threadId === afterBinding.threadId ? "retained" : "reconstructed",
            }),
        removedToolEvidence: retainedDeclaration
          ? "actual callback denied"
          : afterSearch
            ? "direct schema absent; exact deferred discovery withheld; no model call"
            : "catalog omitted; no model call",
        ...(afterSearch ? { catalogSearch: afterSearch } : {}),
        allowedGatewayOperationSucceeded: true,
      };
      proof.scenarioComplete = true;
    },
  );
}

export async function deployPlatformOpenShell(context, platform) {
  // Withdrawal leaves Sources registered to its Secret store. The Platform case
  // creates a new store, so bootstrap its Installation from the empty lane template.
  const statePath = process.env.OPENCLAW_ENTERPRISE_CI_STATE;
  assert.ok(statePath, "The Platform case requires the prepared OpenShell lane.");
  const { prepareFile } = await import("../../scripts/ci/prepare.ts");
  const { env, cleanup } = await prepareFile({
    lane: process.env.OCC_CI_SUITE_VIEW === "full-integration" ? "openshell-policy" : "openshell",
    file: "tests/integration/openshell-withdrawal-real.test.ts",
    statePath,
  });
  assert.ok(cleanup);
  context.after(cleanup);
  assert.ok(env.OCC_TEST_DATABASE_URL);
  const topology = await prepareProductionInstallation(context, {
    databaseUrl: env.OCC_TEST_DATABASE_URL,
    harnessId: "codex",
    withTokenService: true,
    platform,
  });
  await requestGatewayTurns(context, topology, "codex");
  return {
    ...topology,
    async stopAndDetach(afterStop) {
      const { agent, agentPath, gatewayPlacement, harnessNamespace } = topology;
      await stopOpenShellTestAgent(topology, { path: agentPath, agent });
      const snapshot = topology.gatewayPod.spec.volumes.find(
        (volume) => volume.name === "openclaw-configuration",
      ).configMap.name;
      await waitFor("retirement of the extension and its snapshot", async () => {
        const pod = await fixture.maybeResource(
          "pod",
          topology.gatewayPod.metadata.name,
          gatewayPlacement,
        );
        const copy = await fixture.maybeResource("configmap", snapshot, gatewayPlacement);
        return (!pod && !copy) || undefined;
      });
      await afterStop();

      const detached = await topology.request("PATCH", agentPath, { platformDrivers: [] });
      assert.equal(detached.status, 200, JSON.stringify(detached.error));
      const replacement = await redeployOpenShellReplacement(topology, false, (response) =>
        waitForReplacementActivation(topology, response, context),
      );
      assert.deepEqual(replacement.data.platformDrivers, []);
      const harness = await waitForManagedHarnessPod(harnessNamespace, replacement.data);
      assert.notEqual(harness.metadata.uid, topology.harnessPod.metadata.uid);
      const gateway = await resource("pod", await currentGatewayPod(topology), gatewayPlacement);
      assert.equal(gateway.metadata.labels["openclaw.dev/revision"], replacement.data.id);
      return { gateway, harness };
    },
  };
}

export function registerProviderLifecycleTest(workflow) {
  const names = {
    native: "OpenShell runs native OpenClaw workspace and Gateway sessions",
    scratch: "Managed OpenShell refuses operator scratch PVCs before Agent deployment",
    withdrawal: "OpenShell credential withdrawal revokes live model access",
    upstream: "OpenShell model and tool upstream outages fail closed",
  };
  assert.ok(Object.hasOwn(names, workflow), "Unknown OpenShell workflow.");
  if (selected) {
    assert.equal(selectedHarness, workflow === "native" ? "openclaw" : "codex");
  }
  return test(
    names[workflow],
    {
      ...requiresOpenShellK3d,
      ...(demoStatePath === undefined ? { timeout: 2_400_000 } : {}),
    },
    async (testContext) => {
      // Finding 1711: every cleanup this test registers runs, last-registered first, each bounded.
      const reportFixtureOutcome = workflow === "native" || workflow === "scratch";
      const teardown = boundedTeardown(testContext, {
        label: "OpenShell integration teardown",
        onOutcome: reportFixtureOutcome
          ? (outcome) => {
              testContext.diagnostic(
                "openclaw-ci-measurement " +
                  JSON.stringify({ kind: "openshell-fixture-teardown", outcome }),
              );
            }
          : undefined,
      });
      teardownStarted = () => teardown.started;
      const { context } = teardown;
      if (demoStatePath !== undefined) {
        context.after(() => {
          process.removeListener("SIGINT", resolveDemoStop);
          process.removeListener("SIGTERM", resolveDemoStop);
        });
      }
      {
        process.stderr.write(`OpenShell integration: selected real ${workflow} workflow.\n`);
        const topology = await measureOpenShellStage(testContext, "installation", () =>
          prepareProductionInstallation(context, {
            harnessId: selectedHarness,
            ...(workflow === "upstream"
              ? { withTokenService: true, withUpstream: true, gatewayManagedMode: true }
              : {}),
            ...(workflow === "scratch" ? { withScratch: true, withTokenService: true } : {}),
            ...(workflow === "withdrawal"
              ? { withTokenService: true, withPolicyIssuer: true }
              : {}),
            ...(workflow === "native" ? { withTokenService: true } : {}),
            ...(demoStatePath === undefined ? {} : { controllerPort: demoConsolePort }),
          }),
        );
        assert.equal(topology.harnessPod.spec.serviceAccountName, "openshell-sandbox");
        assert.ok(topology.sandbox.metadata.name);
        if (workflow === "upstream") {
          await assertUpstreamGitRelay(topology, topology.harnessPod);
        }
        if (workflow === "scratch") {
          return;
        }
        if (workflow === "native") {
          const { PostgresPlatformState } =
            await import("../../packages/occ/src/state/postgres-state.ts");
          const modelBinding = await new PostgresPlatformState(topology.observerPool).read(
            async (view) => {
              const revision = await view.revisions.findRevision(
                topology.namespaceId,
                topology.agent.id,
                topology.revision.id,
              );
              return revision?.credentialDeployment?.bindings.find(
                ({ consumer }) => consumer.kind === "model",
              );
            },
          );
          assert.equal(modelBinding?.sourceRef.id, topology.agent.harnessAuth.sourceId);
          assert.equal(modelBinding?.projection.environment, "OPENAI_API_KEY");
          // A native worker exposes held startup failures only until its node enrolls.
          // Confirm Workspace visibility before treating an absent service as withdrawn.
          const nativeGateway = topology.gatewayClient();
          assert.ok(
            await nativeGateway.getWorkspace(topology.placement, AbortSignal.timeout(10_000)),
          );
          assert.equal(
            await nativeGateway.getService(
              topology.placement,
              topology.providerSandboxName,
              "",
              AbortSignal.timeout(10_000),
            ),
            undefined,
            "native OpenClaw must withdraw its startup-failure exposure after enrollment.",
          );
          process.stderr.write(
            "OpenShell integration: verifying dedicated native workspace file access.\n",
          );
          await assertNativeOpenClawWorkspaceFiles(topology);
          if (demoStatePath !== undefined) {
            process.stderr.write(
              "OpenShell integration: native worker ready; exposing the new-session browser demo.\n",
            );
            await holdNativeOpenClawDemo(context, topology);
          } else {
            // Restarting OCC exercises its active-revision sweep, which withdraws native
            // exposure without rendered Harness requirements or a preparation pass.
            await topology.pauseWorker();
            const sweepStart = topology.workerEvents.length;
            await topology.resumeWorker();
            await waitFor("native exposure withdrawal after worker restart", () =>
              topology.workerEvents
                .slice(sweepStart)
                .some(
                  (event) =>
                    event.event === "worker.harness-exposure-withdrawn" &&
                    event.revisionId === topology.revision.id &&
                    event.agentId === topology.agent.id,
                )
                ? true
                : undefined,
            );
            process.stderr.write(
              "OpenShell integration: starting successive native worker sessions through Gateway.\n",
            );
            await requestGatewayTurns(context, topology, "openclaw");
            await measureOpenShellStage(testContext, "embedded-refusal", () =>
              assertEmbeddedOpenShellFailsClosed(topology),
            );
          }
          return;
        }
        process.stderr.write(
          "OpenShell integration: checking create-time service exposure authentication boundary.\n",
        );
        await measureOpenShellStage(testContext, "exposure-auth", async () => {
          assert.match(topology.harnessServiceUrl, /^https?:\/\//);
          // OpenShell must preserve the Gateway's bearer header while Codex remains the authenticator.
          let lastServiceObservation = "no response";
          try {
            await waitFor("OpenShell create-time Harness service exposure", async () => {
              try {
                const status = await observeExposedCodexAuthenticationBoundary(
                  topology.harnessServiceUrl,
                  topology.appServerToken,
                );
                lastServiceObservation = `HTTP ${status}`;
                return status === 101 ? true : undefined;
              } catch (error) {
                lastServiceObservation = error instanceof Error ? error.message : String(error);
                return undefined;
              }
            });
          } catch (error) {
            throw new Error(`${error.message} Last observation: ${lastServiceObservation}.`, {
              cause: error,
            });
          }
          for (const token of [undefined, `wrong-${randomUUID()}`]) {
            const status = await observeExposedCodexAuthenticationBoundary(
              topology.harnessServiceUrl,
              token,
            );
            assert.ok(
              [401, 403].includes(status),
              `Codex must reject ${token === undefined ? "missing" : "incorrect"} bearer authentication.`,
            );
          }
          // Retry only endpoint availability above. Preserve the first protocol failure on this route.
          await assertExposedCodexInitializes(topology.harnessServiceUrl, topology.appServerToken);
        });
        process.stderr.write(
          "OpenShell integration: exposed Codex initialized; starting real shell turns through the Agent Gateway.\n",
        );
        await measureOpenShellStage(testContext, "initial-model", async () => {
          let failure = { checkpoint: "gateway-setup", turn: 0, status: null };
          try {
            await requestGatewayTurns(
              context,
              topology,
              "codex",
              (checkpoint, turn, status, replyForm) => {
                if (checkpoint === null) {
                  failure = null;
                  return;
                }
                failure = {
                  checkpoint,
                  turn,
                  replyForm,
                  status:
                    Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
                };
              },
            );
          } catch (error) {
            if (failure) {
              testContext.diagnostic(
                `openclaw-ci-measurement ${JSON.stringify({ kind: "openshell-gateway-turn-failure", ...failure })}`,
              );
            }
            throw error;
          }
        });
        process.stderr.write("OpenShell integration: regular Gateway shell turns passed.\n");
        if (workflow === "upstream") {
          // Retire the Harness used by the positive turns before changing DNS. A fresh
          // lookup alone cannot redirect its already established model connection.
          const replacementId = await measureOpenShellStage(testContext, "replacement", () =>
            assertDuplicateReconciliationDoesNotDuplicateOpenShell(topology, testContext),
          );
          process.stderr.write("OpenShell integration: testing an untrusted model upstream.\n");
          await measureOpenShellStage(testContext, "untrusted-upstream", () =>
            assertModelRouteRefusesUntrustedUpstream(topology, replacementId),
          );
          process.stderr.write(
            "OpenShell integration: untrusted model upstream refused; testing a tool upstream outage.\n",
          );
          await measureOpenShellStage(testContext, "tool-outage", () =>
            assertToolUpstreamOutageFailsClosed(topology, replacementId),
          );
          process.stderr.write(
            "OpenShell integration: tool upstream outage verified; testing a model provider outage.\n",
          );
          await measureOpenShellStage(testContext, "model-outage", () =>
            assertModelProviderOutageFailsClosed(context, topology, replacementId),
          );
        }
        if (workflow === "withdrawal") {
          process.stderr.write(
            "OpenShell integration: testing credential source update and live withdrawal.\n",
          );
          await measureOpenShellStage(testContext, "credential-absence", () =>
            assertAgentVisibleMaterialExcludesCredentials(topology),
          );
          await measureOpenShellStage(testContext, "credential-withdrawal", () =>
            assertCredentialSourceUpdateAndLiveWithdrawal(topology),
          );
          process.stderr.write(
            "OpenShell integration: withdrawal recorded and post-withdrawal turn did not complete; testing embedded fail-closed.\n",
          );
          await measureOpenShellStage(testContext, "embedded-refusal", () =>
            assertEmbeddedOpenShellFailsClosed(topology),
          );
          // Changing gateway authentication restarts its service router. Keep this configuration
          // boundary last so it cannot disrupt the Agent workflow whose behavior is tested above.
          process.stderr.write(
            "OpenShell integration: testing authenticated native policy scopes.\n",
          );
          const receipt = { primaryCheck: null, cleanupCheck: null };
          try {
            await measureOpenShellStage(testContext, "native-policy", () =>
              assertAuthenticatedNativePolicyScopes(topology, receipt),
            );
          } catch (error) {
            testContext.diagnostic(
              "openclaw-ci-measurement " +
                JSON.stringify({
                  kind: "openshell-native-policy-check",
                  stage: "native-policy-scopes",
                  ...receipt,
                }),
            );
            throw error;
          }
          if (topology.vaultCustody) {
            // Retirement follows the normal Agent and Source APIs after both consumers stop.
            const sourceId = topology.agent.harnessAuth.sourceId;
            await removeCredentialTestAgent(topology, {
              path: topology.agentPath,
              agent: topology.agent,
              revision: topology.revision,
            });
            const retired = await topology.request(
              "DELETE",
              `/namespaces/${topology.namespaceId}/credential-sources/${sourceId}`,
            );
            assert.equal(retired.status, 204, JSON.stringify(retired.error));
          }
        }
        return;
      }
    },
  );
}
