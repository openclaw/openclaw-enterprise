import { createConsoleFixtureTransport, fetchLoopback } from "./console-fixture-transport.ts";
import { defaultAgentModel } from "../../apps/controller/src/console/agents/starter-model.mts";
import { prepareNativeAdminConfiguration } from "../../apps/controller/src/gateway/native-admin.ts";
import { createNativeIngressTransport } from "./native-admin-ingress-transport.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { renderPresetTemplate } from "../../packages/contracts/src/index.ts";
import { normalizeOpenAiBaseUrl } from "../../apps/controller/src/drivers/openai-endpoint.ts";
import {
  authenticatedHeaders,
  createAuthenticatedControllerRequest,
  signInWithEmailPassword,
} from "../helpers/auth-session.ts";
import { ensureDevelopmentBootstrap } from "../helpers/bootstrap-installation.mjs";
import { attachPostgresToK3d, attachKeycloakToK3d } from "./k3d-postgres-network.ts";
import { buildControllerTopologyManifests } from "./topology-controller-manifests.ts";
import {
  createNativeTopologyConfiguration,
  createTopologyPresetTemplate,
  topologyModelBindings,
} from "./topology-launch-configuration.ts";
import { parseGatewayObservation } from "./normal-agent-observation-receipts.ts";
import { sessionEvidenceScript } from "./normal-agent-gateway-evidence.ts";
import { withBoundedTeardown } from "../helpers/bounded-teardown.ts";
import { protectedText } from "./qa-secrets.ts";
import {
  assertGatewayModelTurn,
  createKubernetesInstallationConfiguration,
  createRealKubernetesFixture,
  deleteNamespaceExplained,
  kubernetesHash as hash,
  productionGatewayMemoryLimit,
  productionGatewayMemoryLimitGi,
  withinDiagnosticDeadline,
  waitForDeploymentAvailable,
} from "../helpers/kubernetes-real.ts";
import {
  ensureEnvoyGatewayControllers,
  createEnvoyWorkspaceGatewayPlan,
} from "../helpers/envoy-workspace-gateway.mjs";
import { assertKubernetesOtelLogs, reportFailedModelTurn } from "./harness-topology-otel.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { assertDedicatedSkillSourceLifecycle } from "./dedicated-skill-source-lifecycle.ts";
import { withSkillPolicyRestore } from "./skill-policy-restore.ts";
import { waitForWorkspaceReconnect } from "./gateway-workspace-readiness.ts";
import { installedGatewayRpc } from "./installed-gateway-rpc.ts";
import { installPublicGithubReadFixture } from "./public-github-read-k3d.mjs";
import { defaultUsersIAM } from "./default-users-iam.ts";
import { initializeNativeUpgradeInstallation } from "./native-profile-upgrade-installation.ts";
import { installManagedChannelEgressFixture } from "./managed-channel-egress-k3d.ts";

const kubeconfigPath = process.env.OCC_TEST_KUBERNETES_KUBECONFIG;
const kubernetesContext = process.env.OCC_TEST_KUBERNETES_CONTEXT;
const controllerImage = process.env.OCC_TEST_PRODUCTION_CONTROLLER_IMAGE;
const runtimeImage = process.env.OCC_TEST_KUBERNETES_RUNTIME_IMAGE;
const gatewayImage = process.env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE ?? runtimeImage;
const codexImage =
  process.env.OCC_TEST_KUBERNETES_AGENT_IMAGE ??
  process.env.OCC_TEST_KUBERNETES_CODEX_IMAGE ??
  runtimeImage;
const codexSeccompProfile = process.env.OCC_TEST_KUBERNETES_CODEX_SECCOMP_PROFILE;
const databaseUrl = process.env.OCC_TEST_DATABASE_URL;
const providerModel = (process.env.OCC_TEST_OPENAI_MODEL ?? defaultAgentModel).replace(
  /^(?:openai|codex)\//,
  "",
);
const slackSelected = process.env.OCC_TEST_SLACK_LIVE === "1";
const selected =
  !slackSelected &&
  (process.env.OCC_TEST_HARNESS_K3D_REAL === "1" ||
    process.env.OCC_TEST_GATEWAY_ROUTING_REAL === "1" ||
    [runtimeImage, gatewayImage, codexImage].some(Boolean));
const requiresProductionCluster = {
  skip: selected
    ? false
    : "Set an explicit k3d kubeconfig/context, immutable real OpenClaw/Codex runtime image references, a dedicated openclaw_k8s_* PostgreSQL database, and OPENAI_API_KEY for production model-turn proof.",
};
const requiresProductionClusterOtelLogs = {
  skip:
    selected && process.env.OCC_TEST_OTEL_LOGS === "1"
      ? false
      : "Set OCC_TEST_OTEL_LOGS=1 plus the explicit k3d kubeconfig/context, immutable real OpenClaw/Codex runtime image references, dedicated openclaw_k8s_* PostgreSQL database, OPENAI_API_KEY, and an OTLP observation source for production runtime log proof.",
};
const requiresGatewayRouting = {
  skip:
    process.env.OCC_TEST_GATEWAY_ROUTING_REAL === "1"
      ? requiresProductionCluster.skip
      : "Set OCC_TEST_GATEWAY_ROUTING_REAL=1 with Envoy Gateway, cert-manager, and an imported controller image for private routing proof.",
};
const requiresNativeAdminRouting = {
  skip:
    process.env.OCC_TEST_NATIVE_ADMIN_REAL === "1"
      ? requiresGatewayRouting.skip
      : "Set OCC_TEST_NATIVE_ADMIN_REAL=1 with the gateway-routing prerequisites, Playwright Chromium, and a dedicated native-admin Agent domain such as native.localhost.",
};
const requiresLiveSlack = {
  skip: slackSelected
    ? false
    : "Set OCC_TEST_SLACK_LIVE=1 with the production k3d prerequisites, Helm and yq, Slack app/bot credentials, a distinct sender bot token, and a shared test channel.",
};
const installationName = "OpenClaw Kubernetes harness topology integration";
const authSecret = "kubernetes-harness-topology-auth-secret-32-bytes";
const authBaseURL = "https://console.oce.test";
const modelPrefix = "openclaw-agent-model";
const secretRotationProbe = "SECRET_ROTATION_PROBE";
const peerSecretRotationProbe = "SECRET_ROTATION_PEER_PROBE";
const sharedSecretRotationProbe = "SECRET_ROTATION_SHARED_PROBE";
const startupFailurePluginId = "codex-plugin:linear@openai-curated-remote";
const deniedPort = 18791;
const sharedWorkspaceVolumeName = "openclaw-workspace";
const harnessWorkspaceClaimSize = "40Gi";
const harnessWorkspaceSubPaths = Object.freeze(["codex-sessions", "generated-images", "workspace"]);
const {
  kubectl,
  kubectlArguments,
  applyManifest,
  resource,
  resources,
  createControllerIdentity,
  waitFor,
  validatePrerequisites: validateKubernetesPrerequisites,
  provisionAgentTransportSecret,
  startPortForward,
  startPortForwardTarget,
} = createRealKubernetesFixture({
  kubeconfigPath,
  kubernetesContext,
  gatewayImage,
  codexImage,
  databaseUrl,
});

// Cases in one file share an Installation and its Source registrations. Keep the
// private store until every case has stopped its controllers and retired its Pods.
const installationSecretNamespaces = new Set();
after(async () => {
  for (const namespace of installationSecretNamespaces) {
    await kubectl(
      "delete",
      "namespace",
      namespace,
      "--ignore-not-found=true",
      "--wait=true",
      "--timeout=120s",
    );
  }
});

/**
 * Resolve the exact model credential before creating Kubernetes resources. The credential
 * remains in a closure so fixture diagnostics and object inspection cannot enumerate it.
 * @param {"embedded" | "dedicated"} mode
 * @param {string} harnessId
 * @param {{method: "codex_pat", tokenFile: string} | undefined} selection
 * @param {NodeJS.ProcessEnv} [env]
 */
async function resolveTopologyModelAuthentication(mode, harnessId, selection, env = process.env) {
  if (selection !== undefined) {
    assert.ok(selection?.method === "codex_pat", "Unsupported topology model authentication.");
    assert.ok(
      mode === "dedicated" && harnessId === "codex",
      "Codex PAT authentication requires a dedicated Codex Harness.",
    );
    assert.ok(
      env.OCC_TEST_CODEX_OPENAI_BASE_URL === undefined,
      "Codex PAT authentication cannot select an OpenAI API-key endpoint.",
    );
    const value = await protectedText(selection.tokenFile, "Codex service-account PAT");
    return Object.freeze({
      method: "codex_pat",
      environmentName: "CODEX_ACCESS_TOKEN",
      credential: () => value,
    });
  }
  const value = env.OPENAI_API_KEY;
  assert.ok(
    value,
    "OPENAI_API_KEY is required: an actual production provider turn cannot be mocked or skipped.",
  );
  return Object.freeze({
    method: "api_key",
    environmentName: "OPENAI_API_KEY",
    credential: () => value,
  });
}

async function validatePrerequisites() {
  if (process.env.OCC_TEST_GATEWAY_ROUTING_REAL === "1") {
    assert.match(
      controllerImage ?? "",
      /^\S+@sha256:[a-f0-9]{64}$/i,
      "OCC_TEST_PRODUCTION_CONTROLLER_IMAGE must select the imported controller image for routing proof.",
    );
  }
  const kubeconfig = await validateKubernetesPrerequisites();
  return kubeconfig;
}

async function createAuthenticatedControllerUrlRequest(origin, credentials, requestOrigin) {
  const transport = createConsoleFixtureTransport(requestOrigin, origin);
  const session = await signInWithEmailPassword({
    origin: requestOrigin,
    fetch: transport.fetchThroughLoopback,
    email: credentials.email,
    password: credentials.password,
    headers: { host: new URL(requestOrigin).host, origin: requestOrigin },
  });
  return async (method, pathname, payload) => {
    const response = await fetchLoopback(new URL(pathname, origin).href, {
      method,
      headers: {
        ...authenticatedHeaders(session),
        host: new URL(requestOrigin).host,
        origin: requestOrigin,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = await response.text();
    return { status: response.status, ...(body.length === 0 ? {} : JSON.parse(body)) };
  };
}

async function createScopedController(context, identifier, platformNamespace, kubeconfig) {
  const suffix = hash(identifier);
  const account = "openclaw-production-controller";
  const namespaceRole = `oce-production-namespaces-${suffix}`;
  const tenantRole = `oce-production-tenant-${suffix}`;
  const binding = `oce-production-controller-${suffix}`;
  const apiBinding = `oce-production-secret-api-${suffix}`;
  const apiNamespaceRole = `oce-production-secret-namespaces-${suffix}`;
  const apiSecretRole = `oce-production-secrets-${suffix}`;
  const apiConfigurationRole = `oce-production-configurations-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), "openclaw-production-controller-"));
  context.after(async () => {
    await kubectl("delete", "clusterrolebinding", binding, apiBinding, "--ignore-not-found=true");
    await kubectl(
      "delete",
      "clusterrole",
      namespaceRole,
      tenantRole,
      apiNamespaceRole,
      apiSecretRole,
      apiConfigurationRole,
      "--ignore-not-found=true",
    );
    await rm(directory, { recursive: true, force: true });
  });

  await kubectl(
    "create",
    "clusterrole",
    namespaceRole,
    "--verb=create,get,list,patch,update,delete",
    "--resource=namespaces",
  );
  await kubectl(
    "create",
    "clusterrole",
    tenantRole,
    "--verb=create,get,list,patch,update,delete",
    "--resource=deployments.apps,services,serviceaccounts,configmaps,endpointslices.discovery.k8s.io,networkpolicies.networking.k8s.io,resourcequotas,limitranges",
  );
  await kubectl(
    "patch",
    "clusterrole",
    tenantRole,
    "--type=json",
    "--patch",
    JSON.stringify([
      // Match Helm: Compute reads admitted source keys and persists Gateway
      // projections only inside the namespaces that bind this role.
      {
        op: "add",
        path: "/rules/-",
        value: { apiGroups: ["batch"], resources: ["jobs"], verbs: ["get", "create", "delete"] },
      },
      {
        op: "add",
        path: "/rules/-",
        value: { apiGroups: ["apps"], resources: ["replicasets"], verbs: ["get", "list"] },
      },
      {
        op: "add",
        path: "/rules/-",
        value: {
          apiGroups: [""],
          resources: ["secrets"],
          verbs: ["get", "create", "update", "delete"],
        },
      },
      {
        op: "add",
        path: "/rules/-",
        value: { apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch", "patch"] },
      },
      {
        op: "add",
        path: "/rules/-",
        value: { apiGroups: [""], resources: ["pods/proxy"], verbs: ["get"] },
      },
      {
        op: "add",
        path: "/rules/-",
        value: {
          apiGroups: [""],
          resources: ["persistentvolumeclaims"],
          verbs: ["get", "create", "patch", "delete"],
        },
      },
      {
        op: "add",
        path: "/rules/-",
        value: {
          apiGroups: ["gateway.networking.k8s.io"],
          resources: ["httproutes"],
          verbs: ["get", "create", "patch", "delete"],
        },
      },
      {
        op: "add",
        path: "/rules/-",
        value: {
          apiGroups: ["gateway.envoyproxy.io"],
          resources: ["securitypolicies"],
          verbs: ["get", "create", "patch", "delete"],
        },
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
    context: `scoped-production-${suffix}`,
  });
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
    "--verb=get,create,update,patch,delete",
    "--resource=secrets",
  );
  // Match Helm's tenant-api role: credential creation verifies that this exact
  // Agent has no existing Deployment before creating its runtime Secrets.
  await kubectl(
    "patch",
    "clusterrole",
    apiSecretRole,
    "--type=json",
    "--patch",
    JSON.stringify([
      {
        op: "add",
        path: "/rules/-",
        value: { apiGroups: ["apps"], resources: ["deployments"], verbs: ["list"] },
      },
    ]),
  );
  await kubectl(
    "create",
    "clusterrole",
    apiConfigurationRole,
    "--verb=get,list,create,update,patch,delete",
    "--resource=configmaps",
  );
  const apiIdentity = await createControllerIdentity({
    directory,
    platformNamespace,
    kubeconfig,
    account: "openclaw-production-secret-api",
    clusterRole: apiNamespaceRole,
    clusterRoleBinding: apiBinding,
    context: `scoped-secret-api-${suffix}`,
  });
  return {
    ...identity,
    tenantRole,
    apiSecretRole,
    apiConfigurationRole,
    apiAccount: apiIdentity.account,
    apiAuthentication: apiIdentity.authentication,
  };
}

// Keep the provider's public issuer unchanged. A namespace-local Service maps
// its standard HTTPS port to the prepared container's private TLS listener.
async function configureInClusterOidc({
  oidc,
  manifests,
  apiPodSpec,
  apiContainer,
  platformNamespace,
  workspaceGateway,
}) {
  const serviceName = "occ-test-keycloak";
  await applyManifest(
    JSON.stringify({
      apiVersion: "v1",
      kind: "List",
      items: [
        {
          apiVersion: "v1",
          kind: "Service",
          metadata: { name: serviceName, namespace: platformNamespace },
          spec: { ports: [{ name: "https", port: 443, targetPort: 8443 }] },
        },
        {
          apiVersion: "v1",
          kind: "Endpoints",
          metadata: { name: serviceName, namespace: platformNamespace },
          subsets: [{ addresses: [{ ip: oidc.address }], ports: [{ name: "https", port: 8443 }] }],
        },
      ],
    }),
  );
  const service = await resource("service", serviceName, platformNamespace);
  assert.equal(isIP(service.spec.clusterIP), 4, "OIDC Service must have an IPv4 address");
  apiPodSpec.hostAliases = [
    { ip: service.spec.clusterIP, hostnames: [new URL(oidc.issuer).hostname] },
  ];
  const secretName = "occ-test-oidc";
  const gatewayCa = await resource("secret", workspaceGateway.caSecretName, platformNamespace);
  const trustedCertificates = `${Buffer.from(gatewayCa.data["tls.crt"], "base64").toString("utf8")}\n${oidc.caCert}`;
  manifests.items.push({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: secretName, namespace: platformNamespace },
    stringData: { "client-secret": oidc.clientSecret, "ca.crt": trustedCertificates },
  });
  const values = {
    OCC_AUTH_OIDC_ISSUER: oidc.issuer,
    OCC_AUTH_OIDC_AUTHORIZATION_URL: `${oidc.issuer}/protocol/openid-connect/auth`,
    OCC_AUTH_OIDC_TOKEN_URL: `${oidc.issuer}/protocol/openid-connect/token`,
    OCC_AUTH_OIDC_JWKS_URL: `${oidc.issuer}/protocol/openid-connect/certs`,
    OCC_AUTH_OIDC_CLIENT_ID: oidc.clientId,
    OCC_AUTH_OIDC_DISPLAY_NAME: "Keycloak",
    ...(oidc.enrollment === undefined
      ? {}
      : { OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(oidc.enrollment) }),
    OCC_AUTH_RECOVERY_USER_ID: oidc.recoveryUserId,
  };
  apiContainer.env.push(...Object.entries(values).map(([name, value]) => ({ name, value })), {
    name: "OCC_AUTH_OIDC_CLIENT_SECRET",
    valueFrom: { secretKeyRef: { name: secretName, key: "client-secret" } },
  });
  apiContainer.env = apiContainer.env.map((entry) =>
    entry.name === "NODE_EXTRA_CA_CERTS" ? { ...entry, value: "/etc/openclaw/oidc/ca.crt" } : entry,
  );
  apiContainer.volumeMounts.push({
    name: "oidc-ca",
    mountPath: "/etc/openclaw/oidc",
    readOnly: true,
  });
  apiPodSpec.volumes.push({
    name: "oidc-ca",
    secret: { secretName, items: [{ key: "ca.crt", path: "ca.crt" }] },
  });
  manifests.items
    .find(({ kind }) => kind === "NetworkPolicy")
    .spec.egress.push({
      to: [{ ipBlock: { cidr: `${oidc.address}/32` } }],
      ports: [{ protocol: "TCP", port: 8443 }],
    });
}

async function startInClusterControllers(
  context,
  {
    apiConfiguration,
    authBaseURL,
    controller,
    controllerImage: selectedControllerImage = controllerImage,
    controlPlaneAuditEnabled,
    databaseUrl: selectedDatabaseUrl = databaseUrl,
    controllerPort,
    databaseAddress,
    events,
    nativeAdminDomain,
    nativeAdminEnabled,
    oidc,
    platformNamespace,
    installationSecretNamespace,
    workerOptions,
    workspaceGateway,
  },
) {
  const databaseServiceName = "occ-test-postgres";
  const inClusterDatabaseUrl = new URL(selectedDatabaseUrl);
  inClusterDatabaseUrl.hostname = `${databaseServiceName}.${platformNamespace}.svc`;
  inClusterDatabaseUrl.port = "5432";
  const kubernetesEndpoint = await resource("endpoints", "kubernetes", "default");
  const kubernetesAddress = kubernetesEndpoint.subsets?.[0]?.addresses?.[0]?.ip;
  const kubernetesPort = kubernetesEndpoint.subsets?.[0]?.ports?.[0]?.port;
  assert.equal(isIP(kubernetesAddress), 4, "Kubernetes API endpoint must expose IPv4");
  assert.equal(Number.isInteger(kubernetesPort), true, "Kubernetes API endpoint port is required");
  const name = "openclaw-enterprise-api";
  const labels = workspaceGateway.apiPodLabels;
  const configurationSecret = `${name}-installation`;
  const databaseSecret = `${name}-database`;
  const authSecretName = `${name}-auth`;
  const probeConfigMap = `${name}-gateway-probe`;
  const probeSource = await readFile("tests/fixtures/gateway-routing/probe.mjs", "utf8");
  const { manifests, apiPodSpec, apiContainer, workerName, workerLabels } =
    buildControllerTopologyManifests({
      apiConfiguration,
      authBaseURL,
      authSecret,
      controller,
      controllerImage: selectedControllerImage,
      controlPlaneAuditEnabled,
      databaseAddress,
      databaseServiceName,
      inClusterDatabaseUrl,
      kubernetesAddress,
      kubernetesPort,
      labels,
      name,
      configurationSecret,
      databaseSecret,
      authSecretName,
      probeConfigMap,
      probeSource,
      nativeAdminDomain,
      nativeAdminEnabled,
      platformNamespace,
      installationSecretNamespace,
      workerOptions,
      workspaceGateway,
    });
  if (oidc !== undefined) {
    await configureInClusterOidc({
      oidc,
      manifests,
      apiPodSpec,
      apiContainer,
      platformNamespace,
      workspaceGateway,
    });
  }
  await applyManifest(JSON.stringify(manifests), {
    redactions: [
      selectedDatabaseUrl,
      authSecret,
      workspaceGateway.apiKey,
      ...(oidc ? [oidc.clientSecret] : []),
    ],
  });
  await waitForDeploymentAvailable(
    context,
    { kubeconfigPath, kubernetesContext },
    { namespace: platformNamespace, deployment: name, container: "api", labels },
  );
  const pods = await resources(
    "pods",
    platformNamespace,
    "-l",
    Object.entries(labels)
      .map(([key, value]) => `${key}=${value}`)
      .join(","),
  );
  assert.equal(pods.length, 1, "in-cluster OCC API Deployment must have one Pod");
  let forwarding = await startPortForwardTarget(
    platformNamespace,
    `pod/${pods[0].metadata.name}`,
    `${controllerPort ?? 0}:18080`,
  );
  context.after(() => forwarding.stop());
  await waitForDeploymentAvailable(
    context,
    { kubeconfigPath, kubernetesContext },
    {
      namespace: platformNamespace,
      deployment: workerName,
      container: "worker",
      labels: workerLabels,
    },
  );
  const logs = spawn(
    "kubectl",
    kubectlArguments([
      "logs",
      "--namespace",
      platformNamespace,
      `deployment/${workerName}`,
      "--container=worker",
      "--follow=true",
    ]),
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let logError;
  let logStderr = "";
  let stopping = false;
  let observationStopped = false;
  logs.once("error", (error) => {
    logError = error;
  });
  const logExit = new Promise((resolve) =>
    logs.once("close", (code) => {
      if (!stopping && !observationStopped) {
        logError ??= new Error(`Worker log stream exited unexpectedly (${code}): ${logStderr}`);
      }
      resolve();
    }),
  );
  logs.stderr.on("data", (chunk) => {
    logStderr = `${logStderr}${chunk}`.slice(-2048);
  });
  const lines = createInterface({ input: logs.stdout });
  lines.on("line", (line) => {
    try {
      const event = JSON.parse(line);
      if (event.service === "occ-worker" && typeof event.event === "string") {
        events.push(event);
      }
    } catch {
      if (!stopping && !observationStopped) {
        logError ??= new Error("Worker emitted an invalid structured log record.");
      }
    }
  });
  const worker = {
    async stopObservation() {
      if (logError !== undefined) {
        throw logError;
      }
      if (!observationStopped) {
        observationStopped = true;
        logs.kill("SIGTERM");
        await logExit;
        lines.close();
      }
    },
    assertHealthy() {
      if (logError !== undefined) {
        throw logError;
      }
    },
    async stop() {
      if (stopping) {
        return;
      }
      stopping = true;
      try {
        await kubectl(
          "delete",
          "deployment",
          workerName,
          "--namespace",
          platformNamespace,
          "--ignore-not-found=true",
          // Background deletion returns while the worker can still reconcile.
          // Wait for its owned Pods before deleting the Agent namespaces.
          "--cascade=foreground",
          "--wait=true",
          "--timeout=120s",
        );
        const remainingWorkers = await resources(
          "pods",
          platformNamespace,
          "-l",
          Object.entries(workerLabels)
            .map(([key, value]) => `${key}=${value}`)
            .join(","),
        );
        assert.deepEqual(
          remainingWorkers.map(({ metadata }) => metadata.name),
          [],
          "the in-cluster worker Pods must stop before Agent namespace cleanup",
        );
      } finally {
        logs.kill("SIGTERM");
        await logExit;
        lines.close();
      }
      if (logError !== undefined) {
        throw logError;
      }
    },
  };
  context.after(() => worker.stop());
  await once(logs, "spawn");
  let activeApiPod = pods[0];
  return {
    pod: pods[0],
    url: forwarding.url,
    worker,
    async stop() {
      const port = Number(new URL(forwarding.url).port);
      await worker.stop();
      await forwarding.stop();
      await kubectl(
        "delete",
        "deployment",
        name,
        "--namespace",
        platformNamespace,
        "--cascade=foreground",
        "--wait=true",
        "--timeout=120s",
      );
      const remaining = await resources("pods", platformNamespace);
      assert.equal(
        remaining.filter(({ metadata }) =>
          [labels, workerLabels].some((expected) =>
            Object.entries(expected).every(([key, value]) => metadata.labels?.[key] === value),
          ),
        ).length,
        0,
        "both old controller writers must have no remaining Pods before migration",
      );
      return port;
    },
    async imageReceipt() {
      const current = await resources("pods", platformNamespace);
      return [labels, workerLabels].map((expected) => {
        const matching = current.filter(({ metadata }) =>
          Object.entries(expected).every(([key, value]) => metadata.labels?.[key] === value),
        );
        assert.equal(matching.length, 1);
        const pod = matching[0];
        const container = pod.spec.containers.find(
          ({ name }) => name === "api" || name === "worker",
        );
        assert.equal(container.image, selectedControllerImage);
        const status = pod.status.containerStatuses.find(({ name }) => name === container.name);
        assert.match(status.imageID, /sha256:[a-f0-9]{64}$/);
        return { uid: pod.metadata.uid, image: container.image, imageID: status.imageID };
      });
    },
    async restart() {
      const previousUid = activeApiPod.metadata.uid;
      const port = Number(new URL(forwarding.url).port);
      await forwarding.stop();
      await kubectl("rollout", "restart", `deployment/${name}`, "--namespace", platformNamespace);
      await kubectl(
        "rollout",
        "status",
        `deployment/${name}`,
        "--namespace",
        platformNamespace,
        "--timeout=180s",
      );
      const pod = await waitFor("replacement OCC API Pod", async () => {
        const current = await resources("pods", platformNamespace);
        return current.find(
          ({ metadata, status }) =>
            metadata.uid !== previousUid &&
            metadata.deletionTimestamp === undefined &&
            Object.entries(labels).every(([key, value]) => metadata.labels?.[key] === value) &&
            status.conditions?.some(({ type, status }) => type === "Ready" && status === "True"),
        );
      });
      forwarding = await startPortForwardTarget(
        platformNamespace,
        `pod/${pod.metadata.name}`,
        `${port}:18080`,
      );
      activeApiPod = pod;
      return { pod, url: forwarding.url };
    },
  };
}

function installationConfiguration(authentication, platformNamespace, slack, options = {}) {
  const configuration = createKubernetesInstallationConfiguration({
    authentication,
    platformNamespace,
    gatewayImage: options.images?.runtime ?? gatewayImage,
    codexImage: options.images?.runtime ?? codexImage,
    codexSeccompProfile,
    cluster: "k3d-production-harness-topology",
  });
  configuration.drivers.secret.configuration.authentication = authentication;
  configuration.drivers.configuration.id = "configuration-kubernetes-production";
  configuration.drivers.compute.id = "compute-kubernetes-production";
  if (process.env.OCC_TEST_CODEX_OPENAI_BASE_URL !== undefined) {
    configuration.drivers.compute.configuration.runtime.modelProvider = {
      protocol: "openai-responses",
      baseUrl: process.env.OCC_TEST_CODEX_OPENAI_BASE_URL,
    };
  }
  configuration.drivers.plugin = [{ id: "codex-plugin", configuration: {} }];
  // The real Gateway loads its plugins during the first model request.
  configuration.drivers.compute.configuration.resources.gateway.limits.memory =
    productionGatewayMemoryLimit;
  const pluginStatusProxyCidrs = process.env.OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS;
  if (pluginStatusProxyCidrs !== undefined && pluginStatusProxyCidrs.trim().length > 0) {
    configuration.drivers.compute.configuration.network.pluginStatusProxySourceCidrs =
      pluginStatusProxyCidrs
        .split(",")
        .map((cidr) => cidr.trim())
        .filter(Boolean);
  }
  if (options.gatewayTrustedProxyCidrs !== undefined) {
    configuration.drivers.compute.configuration.network.gatewayTrustedProxyCidrs =
      options.gatewayTrustedProxyCidrs;
  }
  configuration.drivers.compute.configuration.resources.namespace.quota = {
    pods: "8",
    "requests.cpu": "2",
    "requests.memory": "2Gi",
    "limits.cpu": "8",
    // Two embedded Agents plus one replacement Gateway may coexist during cutover.
    "limits.memory": `${3 * productionGatewayMemoryLimitGi}Gi`,
    ...options.namespaceQuota,
  };
  configuration.drivers.compute.configuration.servicePrincipalCredentials.expirationSeconds = 3_600;
  if (options.gatewayRouting !== undefined) {
    configuration.drivers.compute.configuration.gatewayRouting = options.gatewayRouting;
    delete configuration.drivers.compute.configuration.network.gatewayClients;
  }
  const channelEgress = slack?.channelEgress ?? options.channelEgress;
  if (channelEgress !== undefined) {
    configuration.drivers.compute.configuration.runtime.channelEgress = channelEgress;
  }
  return configuration;
}

function assertNoSecretMaterial(value, secrets, description) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    if (secret === undefined || secret.length === 0) {
      continue;
    }
    assert.equal(serialized.includes(secret), false, description);
  }
}

function secretApiProtectedValues(topology, extra = []) {
  return [
    topology.protectedModelCredential(),
    topology.secretApi?.initialProbeValue,
    topology.secretApi?.initialPeerProbeValue,
    topology.secretApi?.initialSharedProbeValue,
    topology.secretApi?.rotatedSharedProbeValue,
    topology.secretApi?.missingBackendValue,
    topology.secretApi?.unboundDeleteValue,
    topology.secretApi?.slackAppValue,
    topology.secretApi?.slackBotValue,
    ...extra,
  ];
}

function secretBinding(source) {
  return { source, delivery: { type: "env" } };
}

function assertSecretMetadata(secret, { namespaceId, name }) {
  assert.equal(secret.namespaceId, namespaceId);
  assert.equal(
    Object.hasOwn(secret, "agentId"),
    false,
    "Secret API responses must not expose an Agent owner",
  );
  assert.equal(secret.name, name);
  assert.deepEqual(secret.ref, { kind: "secret", namespaceId, id: secret.id });
  for (const key of [
    "value",
    "agentId",
    "backendRef",
    "backendName",
    "backendNamespaceName",
    "backendKey",
  ]) {
    assert.equal(Object.hasOwn(secret, key), false, `Secret API responses must omit ${key}`);
  }
}

async function createApiSecret(request, namespaceId, name, value) {
  const response = await request("POST", `/namespaces/${namespaceId}/secrets`, {
    name,
    value,
  });
  assertNoSecretMaterial(
    response,
    [value, process.env.OPENAI_API_KEY],
    "Secret create is metadata only",
  );
  assert.equal(
    response.status,
    201,
    `Secret create failed with HTTP ${response.status} (${response.error?.code ?? "unknown"})`,
  );
  assertSecretMetadata(response.data, { namespaceId, name });
  const read = await request("GET", `/namespaces/${namespaceId}/secrets/${response.data.id}`);
  assertNoSecretMaterial(read, [value, process.env.OPENAI_API_KEY], "Secret read is metadata only");
  assert.equal(
    read.status,
    200,
    `Secret read failed with HTTP ${read.status} (${read.error?.code ?? "unknown"})`,
  );
  // Detail reads include consumers; a newly created, unbound Secret has none. Only the exact
  // read reports what its caller may do next: every caller here holds Secret update and delete.
  assert.deepEqual(read.data, {
    ...response.data,
    callerPermissions: { update: true, delete: true },
    consumers: {
      agents: [],
      configurations: [],
      credentialSources: [],
      provisioningRequests: [],
      unreadable: 0,
      truncated: false,
    },
  });
  return response.data;
}

async function createApiStaticSource(request, namespaceId, name, value) {
  const response = await request("POST", `/namespaces/${namespaceId}/credential-sources`, {
    name,
    type: "static",
    secret: value,
  });
  assertNoSecretMaterial(response, [value], "Credential Source create must not return its value");
  assert.equal(response.status, 201, `Credential Source create failed (${response.error?.code})`);
  assert.equal(response.data.state, "ready");
  assert.deepEqual(response.data.ref, {
    kind: "credential_source",
    namespaceId,
    id: response.data.id,
  });
  return response.data;
}

function credentialPath(ref) {
  const collection = ref.kind === "credential_source" ? "credential-sources" : "secrets";
  return `/namespaces/${ref.namespaceId}/${collection}/${ref.id}`;
}

async function updateApiSecret(request, namespaceId, secret, value) {
  const response = await request("PATCH", `/namespaces/${namespaceId}/secrets/${secret.id}`, {
    value,
  });
  assertNoSecretMaterial(
    response,
    [value, process.env.OPENAI_API_KEY],
    "Secret update is metadata only",
  );
  assert.equal(
    response.status,
    200,
    `Secret update failed with HTTP ${response.status} (${response.error?.code ?? "unknown"})`,
  );
  assert.deepEqual(response.data, secret, "Secret update keeps the stable public ref");
  return response.data;
}

async function expectApiFailureWithoutSecret(request, method, path, body, secrets, description) {
  const response = await request(method, path, body);
  assert.ok(response.status >= 400, `${description} unexpectedly succeeded`);
  assertNoSecretMaterial(response, secrets, `${description} must not leak secret material`);
  return response;
}

async function grantCredentialOperate(
  pool,
  namespaceId,
  subjectId,
  resourceId,
  resourceKind = "secret",
) {
  const roleId = `role-${resourceKind}-operate-${randomUUID()}`;
  const bindingId = `binding-${resourceKind}-operate-${randomUUID()}`;
  await pool.query(
    "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, $3, $4::jsonb)",
    [
      roleId,
      namespaceId,
      `${resourceKind} operate`,
      JSON.stringify([{ action: "operate", resourceKind }]),
    ],
  );
  await pool.query(
    `INSERT INTO occ.iam_access_bindings
     (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [bindingId, namespaceId, subjectId, roleId, resourceKind, resourceId],
  );
}

/**
 * An ordinary account with no grant, created through the accounts API. It joins the configured
 * default-user Group as it is created; that Group holds Agent creation in the Namespace named
 * default, and each create there makes the caller that resource's Owner.
 */
async function createDefaultUserRequest({ adminRequest, requestFactory }) {
  const identifier = randomUUID();
  const credentials = {
    email: `default-user-${hash(identifier)}@example.test`,
    password: `default-user-${identifier}`,
  };
  const account = await adminRequest("POST", "/api/auth/accounts", credentials);
  assert.equal(account.status, 201, JSON.stringify(account.error));
  const { principalId } = account.data;
  return { request: await requestFactory(credentials), principalId };
}

/**
 * The caller's deploy gave the Agent's ServicePrincipal operate on exactly the credential the
 * caller can operate, audited as the caller. A Default user's Owner bindings are checked too.
 */
async function assertDeployGrant(
  pool,
  { namespaceId, agent, resourceId, callerId, owner, resourceKind = "secret" },
) {
  if (owner) {
    const owned = await pool.query(
      `SELECT resource_kind, resource_id FROM occ.iam_access_bindings
        WHERE namespace_id = $1 AND identity_subject_id = $2 AND role_id = 'role_config_owner'
          AND resource_id = ANY($3::text[])
        ORDER BY resource_kind`,
      [namespaceId, callerId, [agent.id, resourceId]],
    );
    assert.deepEqual(owned.rows, [
      { resource_kind: "agent", resource_id: agent.id },
      { resource_kind: resourceKind, resource_id: resourceId },
    ]);
  }
  const grant = await pool.query(
    `SELECT identity_subject_id, resource_kind, resource_id FROM occ.iam_access_bindings
      WHERE id = $1`,
    [`binding_${agent.id}_${resourceId}_operate`],
  );
  assert.deepEqual(grant.rows, [
    {
      identity_subject_id: agent.servicePrincipalId,
      resource_kind: resourceKind,
      resource_id: resourceId,
    },
  ]);
  const audit = await pool.query(
    `SELECT actor_id, details->>'agentId' AS agent_id FROM occ.audit_events
      WHERE action = 'openclaw.iam.access_bindings.create' AND resource_id = $1
        AND details->>'reason' = 'agent_deploy'`,
    [resourceId],
  );
  assert.deepEqual(audit.rows, [{ actor_id: callerId, agent_id: agent.id }]);
}

async function createSecretAssignmentCallerRequest({
  pool,
  createPostgresControllerAuth,
  requestFactory,
  installation,
  namespaceId,
  baseURL,
  sourceCredentials = false,
}) {
  const identifier = randomUUID();
  const credentials = {
    email: `secret-assignment-${hash(identifier)}@example.test`,
    password: `secret-assignment-${identifier}`,
  };
  const roleId = `role-secret-assignment-caller-${identifier}`;
  const bindingId = `binding-secret-assignment-caller-${identifier}`;
  const auth = await createPostgresControllerAuth({
    mode: "development",
    installationId: installation.id,
    secret: authSecret,
    baseURL,
    agentDomain: `agents.${new URL(baseURL).hostname}`,
    pool,
  });
  const account = await auth.createAccount({
    email: credentials.email,
    password: credentials.password,
    name: "OpenClaw Secret Assignment Caller",
  });
  const seed = auth.principalSeed(account, { roleId });
  const permissions = [
    { action: "read", resourceKind: "namespace" },
    ...["create", "read", "update", "delete"].flatMap((action) => [
      { action, resourceKind: "configuration" },
      { action, resourceKind: "secret" },
    ]),
    ...["create", "read", "update", "deploy", "operate"].map((action) => ({
      action,
      resourceKind: "agent",
    })),
    { action: "read", resourceKind: "agent_revision" },
    ...(sourceCredentials
      ? ["create", "read"].map((action) => ({ action, resourceKind: "credential_source" }))
      : []),
  ];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [roleId, namespaceId, "Namespace Secret assignment caller", JSON.stringify(permissions)],
    );
    await client.query(
      `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
       VALUES ($1, NULL, NULL, 'principal', $2, $3)`,
      [seed.principal.id, seed.principal.issuer, seed.principal.subject],
    );
    await client.query(
      `INSERT INTO occ.iam_access_bindings
       (id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id)
       VALUES ($1, $2, $3, NULL, $4, NULL, NULL)`,
      [bindingId, namespaceId, seed.principal.id, roleId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  return {
    principalId: seed.principal.id,
    request: await requestFactory(credentials),
  };
}

async function ensureHarnessAdminPrincipal(
  pool,
  createPostgresControllerAuth,
  installation,
  credentials,
  baseURL,
) {
  const auth = await createPostgresControllerAuth({
    mode: "development",
    installationId: installation.id,
    secret: authSecret,
    baseURL,
    agentDomain: `agents.${new URL(baseURL).hostname}`,
    pool,
  });
  const existing = await pool.query('SELECT id FROM occ."user" WHERE email = $1', [
    credentials.email.trim().toLowerCase(),
  ]);
  assert.ok(existing.rows.length <= 1, "the harness administrator email must be unique");
  if (existing.rows.length === 1) {
    try {
      await auth.auth.api.signInEmail({
        body: { email: credentials.email, password: credentials.password },
      });
    } catch (error) {
      throw new Error(
        "The configured OPENCLAW_DEV_PASSWORD does not match the persisted k3d administrator account. Run './scripts/k3d reset' before retrying.",
        { cause: error },
      );
    }
  }
  const account =
    existing.rows[0] ??
    (await auth.createAccount({
      email: credentials.email,
      password: credentials.password,
      name: "OpenClaw Harness Administrator",
    }));
  // Prepared k3d databases outlive demo namespaces, so reruns reuse the bootstrap administrator.
  const existingPrincipal = await pool.query(
    `SELECT id
       FROM occ.iam_identities
      WHERE kind = 'principal' AND issuer = $1 AND subject = $2`,
    [auth.issuer, account.id],
  );
  assert.ok(
    existingPrincipal.rows.length <= 1,
    "the harness administrator external identity must be unique",
  );
  if (existingPrincipal.rows.length === 1) {
    return;
  }
  const seed = auth.principalSeed(account, { grant: "administrator" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const role of seed.roles) {
      await client.query(
        `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
         VALUES ($1, NULL, $2, $3::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [role.id, role.name ?? null, JSON.stringify(role.permissions)],
      );
    }
    await client.query(
      `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
       VALUES ($1, NULL, NULL, 'principal', $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [seed.principal.id, seed.principal.issuer, seed.principal.subject],
    );
    for (const binding of seed.bindings) {
      await client.query(
        `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id)
         VALUES ($1, NULL, $2, NULL, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [
          binding.id,
          binding.subjectId,
          binding.roleId,
          binding.resourceKind ?? null,
          binding.resourceId ?? null,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function storedSecret(pool, namespaceId, secretId) {
  const { rows } = await pool.query(
    `SELECT id, namespace_id, name, driver_id,
            backend_namespace_name, backend_name, backend_key, backend_uid
       FROM occ.secrets
      WHERE namespace_id = $1 AND id = $2`,
    [namespaceId, secretId],
  );
  assert.equal(rows.length, 1, "the Secret metadata must be persisted exactly once");
  const [row] = rows;
  return {
    id: row.id,
    namespaceId: row.namespace_id,
    name: row.name,
    driverId: row.driver_id,
    backendRef: {
      namespaceName: row.backend_namespace_name,
      name: row.backend_name,
      key: row.backend_key,
      uid: row.backend_uid,
    },
  };
}

async function createUndeployedAgent(request, namespaceId, mode, name, secretBindings) {
  const configuration = await request("POST", `/namespaces/${namespaceId}/configurations`, {
    kind: "agent",
    values: createNativeTopologyConfiguration(
      mode === "dedicated" ? "codex" : "openclaw",
      providerModel,
    ),
    ...(secretBindings === undefined ? {} : { secretBindings }),
  });
  assert.equal(configuration.status, 201, JSON.stringify(configuration.error));
  const agent = await request("POST", `/namespaces/${namespaceId}/agents`, {
    name,
    configurationId: configuration.data.id,
    executionMode: mode,
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.error));
  return { configuration: configuration.data, agent: agent.data };
}

async function storedAgent(pool, namespaceId, agentId) {
  const { rows } = await pool.query(
    `SELECT id, namespace_id, service_principal_id, active_revision_id
       FROM occ.agents
      WHERE namespace_id = $1 AND id = $2`,
    [namespaceId, agentId],
  );
  assert.equal(rows.length, 1, "the Agent must be persisted exactly once");
  const [row] = rows;
  return {
    id: row.id,
    namespaceId: row.namespace_id,
    servicePrincipalId: row.service_principal_id,
    activeRevisionId: row.active_revision_id ?? undefined,
  };
}

async function topologyPods(topology) {
  const targets = [...new Set([topology.placement, topology.gatewayPlacement])];
  return (await Promise.all(targets.map((target) => resources("pods", target)))).flat();
}

// The topology's own cleanups, each its own registration (finding 1711), so a worker stop that
// rejects cannot keep the later ones from running. Operations are closures, so resources assigned
// later are read at cleanup time. They run last-registered first: the forward and worker stop
// before the pools, the Postgres network and the Namespaces they use go away.
const productionTopologyCleanupOrder = Object.freeze([
  "gatewayForward",
  "worker",
  "agentWorkloads",
  "productionApp",
  "observerPool",
  "postgresNetwork",
  "gatewayRuntimeNamespace",
  "placementNamespace",
  "temporaryDirectory",
]);

function registerProductionTopologyCleanups(context, operations) {
  let stopped;
  for (const name of [...productionTopologyCleanupOrder].reverse()) {
    const operation = operations[name];
    assert.equal(typeof operation, "function", `production topology cleanup ${name}`);
    // Named for the teardown log: every registration comes from this line. Registered after its
    // test's teardown, each runs at once and throws to stop the setup; register them all first.
    try {
      context.after({ [name]: () => operation() }[name]);
    } catch (error) {
      stopped ??= error;
    }
  }
  if (stopped !== undefined) {
    throw stopped;
  }
}

/**
 * @param {{after(cleanup: () => unknown): unknown, diagnostic(message: string): void}} testContext
 * @param {import("../../packages/contracts/src/index.ts").HarnessExecutionMode} mode
 * @param {{appToken: string, botToken: string, [key: string]: unknown} | undefined} [slack]
 */
async function arrangeProductionTopology(testContext, mode, slack, options = {}) {
  assert.ok(slack === undefined || mode === "dedicated", "Slack requires a dedicated Gateway.");
  // node:test would run these cleanups oldest-first and stop at the first failure (finding 1711).
  const context = withBoundedTeardown(testContext, { label: "production topology teardown" });
  const controllerImage =
    options.images?.controller ?? process.env.OCC_TEST_PRODUCTION_CONTROLLER_IMAGE;
  const gatewayImage =
    options.images?.runtime ?? process.env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE ?? runtimeImage;
  const databaseUrl = options.databaseUrl ?? process.env.OCC_TEST_DATABASE_URL;
  const loggingObservationStartedAt = Date.now();
  const includeSecretProbes = options.secretLifecycle === true;
  // The upgrade case creates its Agent on the previous release, before Embedded accepted Sources.
  const embeddedSource = mode === "embedded" && options.upgrade === undefined;
  const usesModelSource = embeddedSource || options.embeddedCutover === true;
  const harnessId = options.harnessId ?? (mode === "dedicated" ? "codex" : "openclaw");
  if (mode === "dedicated") {
    assert.match(
      controllerImage ?? "",
      /^\S+@sha256:[a-f0-9]{64}$/i,
      "Dedicated storage requires the imported controller image for node enrollment through routing.",
    );
  }
  const modelAuthentication = await resolveTopologyModelAuthentication(
    mode,
    harnessId,
    options.modelAuthentication,
  );
  const modelCredential = modelAuthentication.credential();
  const kubeconfig = await validatePrerequisites();
  const identifier = randomUUID();
  let credentials =
    options.credentials ??
    Object.freeze({
      email: `admin-kubernetes-${hash(identifier)}@example.test`,
      password: `kubernetes-harness-${identifier}`,
    });
  const controllerDefaultOrigin =
    options.controllerPort === undefined ? authBaseURL : `${authBaseURL}:${options.controllerPort}`;
  // Development bootstrap accepts only loopback DNS. The production API below
  // keeps the browser ingress origin chosen by the scenario.
  const bootstrapOrigin = new URL(controllerDefaultOrigin);
  bootstrapOrigin.hostname = "console.oce.localhost";
  const bootstrapAuthBaseURL = bootstrapOrigin.origin;
  const controllerAuthBaseURL = options.publicOrigin ?? controllerDefaultOrigin;
  const nativeAdmin = {
    enabled: options.nativeAdmin?.enabled ?? false,
    domain: options.nativeAdmin?.domain ?? `agents.${new URL(controllerAuthBaseURL).hostname}`,
  };
  /** @type {string | undefined} */
  let gatewayPassword =
    options.gatewayPassword === false ? undefined : randomBytes(32).toString("base64url");
  let inClusterWorker;
  let restartInClusterApi;
  let activeInClusterControllers;
  let baselineInitialization;
  const workerOptions = {
    pollIntervalMs: 50,
    leaseDurationMs: 60_000,
    maxAttempts: 30,
    convergenceTimeoutMs: 900_000,
    ...options.worker,
  };
  const platformNamespace = `oce-production-${mode}-${hash(identifier)}`;
  await kubectl("create", "namespace", platformNamespace);
  context.after(async () => {
    try {
      await inClusterWorker?.stop();
    } finally {
      await kubectl(
        "delete",
        "namespace",
        platformNamespace,
        "--ignore-not-found=true",
        "--wait=true",
        "--timeout=120s",
      );
    }
  });
  const controller = await createScopedController(
    context,
    identifier,
    platformNamespace,
    kubeconfig,
  );
  // Shared infrastructure and API credentials exist before any Agent is created.
  // The production Compute Driver alone supplies each Agent's route and endpoint.
  let workspaceGateway;
  if (mode === "dedicated" || options.workspaceGateway === true) {
    const gatewayHelpers = {
      kubectl,
      applyManifest,
      resource,
      resources,
      waitFor,
      assertDeniedConnection,
    };
    await ensureEnvoyGatewayControllers(gatewayHelpers);
    workspaceGateway = await createEnvoyWorkspaceGatewayPlan(
      context,
      { platformNamespace, sandboxPreview: options.sandboxPreview },
      gatewayHelpers,
    );
  }
  const approvedClient = "approved-gateway-client";
  await kubectl(
    "run",
    approvedClient,
    "--namespace",
    platformNamespace,
    `--image=${gatewayImage}`,
    "--image-pull-policy=IfNotPresent",
    "--restart=Never",
    "--labels=app.kubernetes.io/name=approved-gateway-client",
    "--command",
    "--",
    "node",
    "-e",
    `require("node:net").createServer((socket) => socket.end()).listen(${deniedPort}, "0.0.0.0")`,
  );
  await kubectl(
    "wait",
    "--namespace",
    platformNamespace,
    "--for=condition=Ready",
    `pod/${approvedClient}`,
    "--timeout=180s",
  );
  const [
    { default: pg },
    { BOOTSTRAP_DEFAULT_NAMESPACE_NAME, PostgresPlatformState },
    { createPostgresControllerAuth },
    { loadInstallationConfiguration },
    { composeProduction },
    { createControllerWorker },
    { kubernetesNamespaceName },
  ] = await Promise.all([
    import("pg"),
    import("../../packages/occ/src/index.ts"),
    import("../../apps/controller/src/auth/index.ts"),
    import("../../apps/controller/src/composition/installation-config.ts"),
    import("../../apps/controller/src/composition/production.ts"),
    import("../../apps/controller/src/worker.ts"),
    import("../../apps/controller/src/drivers/compute/kubernetes/index.ts"),
  ]);

  let managedChannelEgress;
  if (slack !== undefined || options.channelEgress !== undefined) {
    assert.ok(workspaceGateway, "Channel egress topology requires the production Gateway");
    const installed = await installManagedChannelEgressFixture({
      ...(options.channelEgressCapacity === undefined
        ? {}
        : { listenerCapacity: options.channelEgressCapacity }),
      ...(options.channelEgress?.upstreamProxies === undefined
        ? {}
        : { upstreamProxies: options.channelEgress.upstreamProxies }),
      ...(options.channelEgress?.proxyTrust === undefined
        ? {}
        : { proxyTrust: options.channelEgress.proxyTrust }),
      controller,
      namespace: platformNamespace,
      controllerImage,
      workspaceGateway,
      resource,
      kubectl,
      applyManifest,
    });
    managedChannelEgress = installed.channelEgress;
    if (slack !== undefined) {
      Object.assign(slack, installed);
    }
  }
  const directory = await mkdtemp(join(tmpdir(), `oce-k3d-production-${mode}-`));
  const startupPath = join(directory, "api-installation.yaml");
  const workerStartupPath = join(directory, "worker-installation.yaml");
  const workerConfiguration = installationConfiguration(
    controller.authentication,
    platformNamespace,
    slack,
    workspaceGateway === undefined
      ? {}
      : {
          images: options.images,
          namespaceQuota: options.namespaceQuota,
          gatewayRouting: workspaceGateway.routing,
          gatewayTrustedProxyCidrs: workspaceGateway.nativeOptions.gatewayAuth.trustedProxies,
          ...(managedChannelEgress === undefined ? {} : { channelEgress: managedChannelEgress }),
        },
  );
  if (usesModelSource || slack !== undefined || managedChannelEgress !== undefined) {
    workerConfiguration.drivers.token_service = { id: "occ", configuration: {} };
  }
  // Cases share an Installation, so keep its policy after the Default user case
  // creates durable Owner bindings. Kubernetes cleanup does not remove those grants.
  workerConfiguration.iam = defaultUsersIAM();
  const publicGithubRead =
    options.publicGithubRead !== true
      ? undefined
      : await installPublicGithubReadFixture({
          namespace: platformNamespace,
          controllerImage,
          kubectl,
          applyManifest,
          waitFor,
        });
  if (publicGithubRead !== undefined) {
    workerConfiguration.drivers.compute.configuration.network.publicGithubRead =
      publicGithubRead.peer;
  }
  const apiConfiguration = structuredClone(workerConfiguration);
  if (workspaceGateway !== undefined) {
    apiConfiguration.drivers.configuration.configuration.authentication = { mode: "inCluster" };
    apiConfiguration.drivers.secret.configuration.authentication = { mode: "inCluster" };
    apiConfiguration.drivers.compute.configuration.authentication = { mode: "inCluster" };
  } else {
    apiConfiguration.drivers.secret.configuration.authentication = controller.apiAuthentication;
  }
  await writeFile(startupPath, JSON.stringify(apiConfiguration), { mode: 0o600 });
  await writeFile(workerStartupPath, JSON.stringify(workerConfiguration), { mode: 0o600 });
  const observerPool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const platformState = new PostgresPlatformState(observerPool);
  let detachPostgres;
  let detachKeycloak;
  let oidc;
  let databaseAddress;
  let workerPool;
  let worker;
  let productionApp;
  let controllerApiPod;
  let namespaceId;
  let placement;
  let gatewayRuntimeNamespace;
  let gatewayPlacement;
  /** @type {Awaited<ReturnType<typeof startPortForward>> | undefined} */
  let forwarding;
  registerProductionTopologyCleanups(context, {
    gatewayForward: () => forwarding?.stop(),
    worker: async () => {
      if (worker !== undefined) {
        await worker.stop();
      } else if (workerPool !== undefined) {
        await workerPool.end();
      }
    },
    agentWorkloads: async () => {
      if (namespaceId === undefined) {
        return;
      }
      const selector = `app.kubernetes.io/managed-by=openclaw-enterprise,openclaw.dev/namespace=${namespaceId},openclaw.dev/agent`;
      const namespaces = [...new Set([placement, gatewayPlacement].filter(Boolean))];
      const deadline = Date.now() + 120_000;
      for (const namespace of namespaces) {
        // Namespace deletion can defer other resources for half the Gateway's
        // 330s grace, even when it exits promptly. Stop owned Deployments first
        // so namespace deletion starts with no Agent or Gateway Pods remaining.
        const remainingMs = deadline - Date.now();
        assert.ok(remainingMs > 0, "owned workload cleanup must finish within 120s");
        await kubectl(
          "delete",
          "deployment",
          "--namespace",
          namespace,
          "--selector",
          selector,
          "--ignore-not-found=true",
          "--cascade=foreground",
          "--wait=true",
          `--timeout=${remainingMs}ms`,
        );
        // A Pod can still be terminating after its Deployment is removed.
        // Require its disappearance before starting namespace deletion.
        let remainingPodNames = [];
        await waitFor(
          () =>
            `owned Agent and Gateway Pods to stop before namespace cleanup: ${remainingPodNames.join(", ")}`,
          async () => {
            const pods = await resources(
              "pods",
              namespace,
              "-l",
              `${selector},openclaw.dev/workload-role in (gateway,agent)`,
            );
            remainingPodNames = pods.map(({ metadata }) => metadata.name);
            return remainingPodNames.length === 0 ? true : undefined;
          },
          Math.max(0, deadline - Date.now()),
        );
      }
    },
    productionApp: () => productionApp?.close(),
    observerPool: () => observerPool.end(),
    postgresNetwork: async () => {
      try {
        await detachPostgres?.();
      } finally {
        await detachKeycloak?.();
      }
    },
    gatewayRuntimeNamespace: async () => {
      if (gatewayRuntimeNamespace !== undefined && gatewayRuntimeNamespace !== placement) {
        await kubectl(
          "delete",
          "namespace",
          gatewayRuntimeNamespace,
          "--ignore-not-found=true",
          "--wait=true",
          "--timeout=120s",
        );
      }
    },
    placementNamespace: async () => {
      if (placement !== undefined) {
        await deleteNamespaceExplained(kubectl, placement);
      }
    },
    temporaryDirectory: () => rm(directory, { recursive: true, force: true }),
  });

  // Docker may replace published-port connections when another network attaches.
  // Complete that topology change before opening the observer/bootstrap pools;
  // its registered cleanup runs only after those pools and the workers stop.
  if (workspaceGateway !== undefined) {
    databaseAddress = await attachPostgresToK3d((cleanup) => {
      detachPostgres = cleanup;
    });
  }
  if (options.oidc !== undefined) {
    assert.ok(
      workspaceGateway,
      "real OIDC browser proof requires the in-cluster routed controller",
    );
    const address = await attachKeycloakToK3d((cleanup) => {
      detachKeycloak = cleanup;
    }, options.oidc);
    oidc = { ...options.oidc, address };
  }
  // The upgrade database has roles/schemas only. Let the old image own its
  // first migration and bootstrap before the current observer reads any tables.
  let activeInstallation =
    options.upgrade === undefined ? await platformState.loadInstallation() : undefined;

  let createdFreshInstallation = false;
  if (options.upgrade !== undefined) {
    baselineInitialization = await initializeNativeUpgradeInstallation(context, {
      image: options.upgrade.initializerImages.baseline,
      migrationUrl: options.upgrade.migrationUrl,
      databaseUrl,
      email: credentials.email,
      authSecret,
      authBaseURL: controllerAuthBaseURL,
      agentDomain: nativeAdmin.domain,
      installationName,
    });
    credentials = baselineInitialization.credentials;
    activeInstallation = await platformState.loadInstallation();
    assert.ok(activeInstallation, "the old image must persist the initial Installation");
    createdFreshInstallation = true;
  } else if (activeInstallation !== undefined) {
    await ensureHarnessAdminPrincipal(
      observerPool,
      createPostgresControllerAuth,
      activeInstallation,
      credentials,
      controllerAuthBaseURL,
    );
    context.diagnostic(`reusing pre-initialized Installation ${activeInstallation.id}`);
  } else {
    // Bootstrap establishes IAM and the initial default Namespace; production API/worker owns deployment.
    await ensureDevelopmentBootstrap(context, {
      databaseUrl,
      email: credentials.email,
      password: credentials.password,
      authSecret,
      authBaseURL: bootstrapAuthBaseURL,
      agentDomain: `agents.${new URL(bootstrapAuthBaseURL).hostname}`,
      installationName,
    });
    activeInstallation = await platformState.loadInstallation();
    assert.ok(activeInstallation, "development bootstrap must persist the Installation");
    await ensureHarnessAdminPrincipal(
      observerPool,
      createPostgresControllerAuth,
      activeInstallation,
      credentials,
      controllerAuthBaseURL,
    );
    createdFreshInstallation = true;
  }

  const installationSecretNamespace =
    workerConfiguration.drivers.token_service !== undefined
      ? `oce-installation-secrets-${hash(`${new URL(databaseUrl).pathname}/${activeInstallation.id}`)}`
      : undefined;
  const loadDrivers = (path) =>
    loadInstallationConfiguration({
      mode: "production",
      environment: {
        OCC_CONFIG_PATH: path,
        OCC_INSTALLATION_SECRET_NAMESPACE: installationSecretNamespace,
      },
    });
  const drivers = workspaceGateway === undefined ? await loadDrivers(startupPath) : undefined;
  if (installationSecretNamespace !== undefined) {
    const firstUse = !installationSecretNamespaces.has(installationSecretNamespace);
    if (firstUse) {
      await kubectl("create", "namespace", installationSecretNamespace);
      installationSecretNamespaces.add(installationSecretNamespace);
    }
    // Match the production chart's private custody roles. Each case gets its
    // own bindings because its controller ServiceAccounts live in a new Namespace.
    for (const [component, account, verbs] of [
      ["api", controller.apiAccount, "get,create,update,delete"],
      ["worker", controller.account, "get,delete"],
    ]) {
      const role = `occ-${component}-installation-secrets`;
      if (firstUse) {
        await kubectl(
          "create",
          "role",
          role,
          "--namespace",
          installationSecretNamespace,
          `--verb=${verbs}`,
          "--resource=secrets",
        );
      }
      await kubectl(
        "create",
        "rolebinding",
        `${role}-${hash(identifier)}`,
        "--namespace",
        installationSecretNamespace,
        `--role=${role}`,
        `--serviceaccount=${platformNamespace}:${account}`,
      );
    }
  }

  if (oidc !== undefined) {
    // External sign-in activates the guarded profile with a real, existing recovery
    // account. Its account ID is distinct from the IAM principal used for grants.
    const recovery = await observerPool.query('SELECT id FROM occ."user" WHERE email = $1', [
      credentials.email.trim().toLowerCase(),
    ]);
    assert.equal(recovery.rows.length, 1, "OIDC requires the exact bootstrap recovery account");
    oidc = { ...oidc, recoveryUserId: recovery.rows[0].id };
  }
  const events = [];
  let controllerUrl;
  let requestFactory;
  if (workspaceGateway !== undefined) {
    const controllerApi = await startInClusterControllers(context, {
      apiConfiguration,
      authBaseURL: controllerAuthBaseURL,
      controller,
      controllerImage,
      databaseUrl,
      databaseAddress,
      controllerPort: options.controllerPort,
      controlPlaneAuditEnabled: options.controlPlaneAuditEnabled,
      events,
      nativeAdminDomain: nativeAdmin.domain,
      nativeAdminEnabled: nativeAdmin.enabled,
      oidc,
      platformNamespace,
      installationSecretNamespace,
      workerOptions,
      workspaceGateway,
    });
    activeInClusterControllers = controllerApi;
    inClusterWorker = controllerApi.worker;
    restartInClusterApi = controllerApi.restart;
    controllerApiPod = controllerApi.pod;
    controllerUrl = controllerApi.url;
    requestFactory = (requestCredentials) =>
      createAuthenticatedControllerUrlRequest(
        controllerUrl,
        requestCredentials,
        controllerAuthBaseURL,
      );
  } else {
    productionApp = await composeProduction({
      mode: "production",
      host: "127.0.0.1",
      databaseUrl,
      authSecret,
      authBaseURL: controllerAuthBaseURL,
      nativeAdmin,
      drivers,
    });
    requestFactory = (requestCredentials) =>
      createAuthenticatedControllerRequest(
        productionApp,
        requestCredentials,
        controllerAuthBaseURL,
      );
  }
  if (workspaceGateway === undefined && options.controllerPort !== undefined) {
    await productionApp.listen({ host: "127.0.0.1", port: options.controllerPort ?? 0 });
    const address = productionApp.server.address();
    assert.ok(address && typeof address === "object");
    controllerUrl = `http://127.0.0.1:${address.port}`;
  }
  let workspaceRequest;
  if (workspaceGateway !== undefined) {
    const controllerRequest = await requestFactory(credentials);
    workspaceRequest = async (...args) => {
      const response = await controllerRequest(...args);
      assertNoSecretMaterial(
        response,
        [modelCredential, workspaceGateway.apiKey],
        "workspace-files controller response must not expose credentials",
      );
      return response;
    };
  }
  let adminRequest = await requestFactory(credentials);
  let request = adminRequest;
  let secretAssignmentPrincipalId;
  // Default users create Agents only in the Namespace named default. Each case's teardown deletes
  // its tenant namespace, so only the case that creates the Installation can use default.
  assert.ok(
    createdFreshInstallation || options.defaultUser !== true,
    "the Default user case needs a fresh Installation's default Namespace; run it first on a new database",
  );
  if (createdFreshInstallation) {
    const namespaces = await adminRequest("GET", "/namespaces");
    assert.equal(namespaces.status, 200, JSON.stringify(namespaces.error));
    const defaultNamespace = namespaces.data.find(
      ({ name }) => name === BOOTSTRAP_DEFAULT_NAMESPACE_NAME,
    );
    assert.ok(defaultNamespace, "fresh bootstrap must expose the default Namespace");
    namespaceId = defaultNamespace.id;
  } else {
    const createdNamespace = await adminRequest("POST", "/namespaces", {
      name: `production-${mode}-${randomUUID()}`,
    });
    assert.equal(createdNamespace.status, 201);
    namespaceId = createdNamespace.data.id;
  }
  placement = kubernetesNamespaceName(namespaceId);
  gatewayRuntimeNamespace = kubernetesNamespaceName(namespaceId);
  gatewayPlacement = mode === "dedicated" ? gatewayRuntimeNamespace : placement;
  if (workspaceGateway === undefined) {
    workerPool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    worker = createControllerWorker({
      mode: "production",
      pool: workerPool,
      drivers: await loadDrivers(workerStartupPath),
      ...workerOptions,
      emit: (event) => events.push(event),
    });
    await worker.start();
  }

  // The real production worker must remain pending until an operator grants this exact tenant.
  await waitFor(`the production worker to create tenant namespace ${placement}`, async () => {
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
  await kubectl(
    "create",
    "rolebinding",
    "openclaw-production-secret-api",
    "--namespace",
    placement,
    `--clusterrole=${controller.apiSecretRole}`,
    `--serviceaccount=${platformNamespace}:${controller.apiAccount}`,
  );
  await kubectl(
    "create",
    "rolebinding",
    "openclaw-production-configuration-api",
    "--namespace",
    placement,
    `--clusterrole=${controller.apiConfigurationRole}`,
    `--serviceaccount=${platformNamespace}:${controller.apiAccount}`,
  );
  for (const verb of ["get", "create"]) {
    const secretAccess = await kubectl(
      "auth",
      "can-i",
      verb,
      "secrets",
      "--namespace",
      placement,
      `--as=system:serviceaccount:${platformNamespace}:${controller.account}`,
    ).catch(({ stdout }) => stdout);
    assert.equal(
      secretAccess.trim(),
      "yes",
      `worker Secret ${verb} access must match the node enrollment role`,
    );

    const apiAccess = await kubectl(
      "auth",
      "can-i",
      verb,
      "secrets",
      "--namespace",
      placement,
      `--as=system:serviceaccount:${platformNamespace}:${controller.apiAccount}`,
    );
    assert.equal(apiAccess.trim(), "yes", `the production API requires Secret ${verb} access`);

    // Independent operator bootstrap credentials remain separate from application identities.
    const operatorAccess = await kubectl(
      "auth",
      "can-i",
      verb,
      "secrets",
      "--namespace",
      placement,
    );
    assert.equal(operatorAccess.trim(), "yes", `the external test operator must authorize ${verb}`);
  }

  for (const verb of ["list", "patch"]) {
    const denied = await kubectl(
      "auth",
      "can-i",
      verb,
      "secrets",
      "--namespace",
      placement,
      `--as=system:serviceaccount:${platformNamespace}:${controller.account}`,
    ).catch(({ stdout }) => stdout);
    assert.equal(denied.trim(), "no", `node enrollment must not grant Secret ${verb} access`);
  }

  await waitFor(`the production worker to provision tenant ${placement}`, async () => {
    const observation = await request("GET", `/namespaces/${namespaceId}`);
    assert.equal(observation.status, 200);
    return observation.data.status === "ready" ? observation.data : undefined;
  });

  let secretApi;
  let slackSources;
  {
    const secretAssignmentCaller =
      options.defaultUser === true
        ? await createDefaultUserRequest({ adminRequest, requestFactory })
        : await createSecretAssignmentCallerRequest({
            pool: observerPool,
            createPostgresControllerAuth,
            requestFactory,
            installation: activeInstallation,
            namespaceId,
            baseURL: controllerAuthBaseURL,
            sourceCredentials: usesModelSource || slack !== undefined,
          });
    request = secretAssignmentCaller.request;
    secretAssignmentPrincipalId = secretAssignmentCaller.principalId;

    const enrollModel = embeddedSource ? createApiStaticSource : createApiSecret;
    const model = await enrollModel(request, namespaceId, "model-key", modelCredential);
    secretApi = { assignmentPrincipalId: secretAssignmentPrincipalId, model };
    if (slack !== undefined) {
      const slackAppValue = slack.appToken;
      const slackBotValue = slack.botToken;
      slackSources = {
        app: await createApiStaticSource(request, namespaceId, "slack-app-token", slackAppValue),
        bot: await createApiStaticSource(request, namespaceId, "slack-bot-token", slackBotValue),
      };
      Object.assign(secretApi, { slackAppValue, slackBotValue });
    }
    if (includeSecretProbes) {
      const initialProbeValue = `secret-rotation-initial-${randomUUID()}`;
      const probeSecret = await createApiSecret(
        request,
        namespaceId,
        "rotation-probe",
        initialProbeValue,
      );
      const initialPeerProbeValue = `secret-rotation-peer-${randomUUID()}`;
      const peerProbeSecret = await createApiSecret(
        request,
        namespaceId,
        "rotation-peer-probe",
        initialPeerProbeValue,
      );
      const initialSharedProbeValue = `secret-rotation-shared-initial-${randomUUID()}`;
      const sharedProbeSecret = await createApiSecret(
        request,
        namespaceId,
        "rotation-shared-probe",
        initialSharedProbeValue,
      );
      const missingBackendValue = `missing-backend-secret-${randomUUID()}`;
      const missingBackendSecret = await createApiSecret(
        request,
        namespaceId,
        "missing-backend",
        missingBackendValue,
      );
      const unboundDeleteValue = `unbound-delete-${randomUUID()}`;
      const unboundDeleteSecret = await createApiSecret(
        request,
        namespaceId,
        "unbound-delete",
        unboundDeleteValue,
      );
      secretApi = {
        assignmentPrincipalId: secretAssignmentPrincipalId,
        ...secretApi,
        probe: probeSecret,
        peerProbe: peerProbeSecret,
        sharedProbe: sharedProbeSecret,
        missingBackend: missingBackendSecret,
        unboundDelete: unboundDeleteSecret,
        initialProbeValue,
        initialPeerProbeValue,
        initialSharedProbeValue,
        missingBackendValue,
        unboundDeleteValue,
      };
    }
    if (options.bindingNegativeControl !== false) {
      // A creator owns its credential. Use an administrator's credential for the denial.
      const unownedValue = `unowned-model-${randomUUID()}`;
      const unowned = await enrollModel(
        adminRequest,
        namespaceId,
        `unowned-model-${randomUUID()}`,
        unownedValue,
      );
      const ungranted = await createUndeployedAgent(
        request,
        namespaceId,
        mode,
        `ungranted-model-${randomUUID()}`,
      );
      const actorDenied = await expectApiFailureWithoutSecret(
        request,
        "PATCH",
        `/namespaces/${namespaceId}/agents/${ungranted.agent.id}`,
        {
          configurationId: ungranted.agent.configurationId,
          ...topologyModelBindings(unowned.ref, modelAuthentication.method),
        },
        [modelCredential, unownedValue],
        "Harness auth assignment without exact credential operate",
      );
      assert.equal(actorDenied.status, 403);
    }
    if (options.defaultUser !== true) {
      await Promise.all(
        [
          secretApi.model,
          secretApi.probe,
          secretApi.peerProbe,
          secretApi.sharedProbe,
          secretApi.missingBackend,
          secretApi.unboundDelete,
          ...Object.values(slackSources ?? {}),
        ]
          .filter(Boolean)
          .map((secret) =>
            grantCredentialOperate(
              observerPool,
              namespaceId,
              secretAssignmentPrincipalId,
              secret.id,
              secret.ref.kind,
            ),
          ),
      );
    }
  }

  let slackBindings = {};
  if (slack !== undefined) {
    slackBindings = {
      SLACK_APP_TOKEN: secretBinding(slackSources.app.ref),
      SLACK_BOT_TOKEN: secretBinding(slackSources.bot.ref),
    };
  }
  const secretBindings = {
    ...(includeSecretProbes
      ? {
          [secretRotationProbe]: secretBinding(secretApi.probe.ref),
          [sharedSecretRotationProbe]: secretBinding(secretApi.sharedProbe.ref),
        }
      : {}),
    ...slackBindings,
  };
  const selectedNativeOptions =
    workspaceGateway === undefined
      ? options.nativeOptions
      : { ...options.nativeOptions, ...workspaceGateway.nativeOptions };
  const nativeOptions =
    gatewayPassword === undefined || selectedNativeOptions?.gatewayAuth === undefined
      ? selectedNativeOptions
      : {
          ...selectedNativeOptions,
          gatewayAuth: {
            ...selectedNativeOptions.gatewayAuth,
            auth: {
              ...selectedNativeOptions.gatewayAuth.auth,
              password: {
                source: "env",
                provider: "default",
                id: "OPENCLAW_GATEWAY_PASSWORD",
              },
            },
          },
        };
  // Exercise Preset selection through the same creation APIs as the console. The
  // scoped caller still needs its own credential grants; the template grants nothing.
  const launchValues = createNativeTopologyConfiguration(
    harnessId,
    providerModel,
    slack,
    nativeOptions,
  );
  if (publicGithubRead !== undefined) {
    launchValues.plugins.entries.codex.config.appServer.networkProxy = {
      enabled: true,
      mode: "limited",
      allowLocalBinding: false,
      domains: { [publicGithubRead.peer.address]: "allow" },
    };
  }
  if (gatewayPassword !== undefined) {
    assert.deepEqual(launchValues.gateway.auth.password, {
      source: "env",
      provider: "default",
      id: "OPENCLAW_GATEWAY_PASSWORD",
    });
  }
  const template = createTopologyPresetTemplate(
    launchValues,
    mode,
    secretApi.model.ref,
    secretBindings,
    modelAuthentication.method,
  );
  const modelReference = template.variables.model.default;
  const presetsPath = `/namespaces/${namespaceId}/presets`;
  const preset = await adminRequest("POST", presetsPath, {
    name: `production-${mode}-${randomUUID()}`,
    template,
  });
  assert.equal(preset.status, 201, JSON.stringify(preset.error));
  const presetPath = `${presetsPath}/${preset.data.id}`;
  const selectedPreset = await adminRequest("GET", presetPath);
  assert.equal(selectedPreset.status, 200, JSON.stringify(selectedPreset.error));
  assert.equal(
    selectedPreset.data.template.agent.harnessAuth.method,
    template.agent.harnessAuth.method,
  );
  const launch = renderPresetTemplate(selectedPreset.data.template, {
    name: `production-${mode}-${randomUUID()}`,
    credentialId: secretApi.model.ref.id,
  });
  assert.deepEqual(launch.configuration.values, launchValues);
  async function assertPresetIndependent(configuration) {
    const changedPreset = await adminRequest("PATCH", presetPath, { template: {} });
    assert.equal(changedPreset.status, 200, JSON.stringify(changedPreset.error));
    const deletedPreset = await adminRequest("DELETE", presetPath);
    assert.equal(deletedPreset.status, 204, JSON.stringify(deletedPreset.error));
    const independentConfiguration = await request(
      "GET",
      `/namespaces/${namespaceId}/configurations/${configuration.data.id}`,
    );
    assert.equal(independentConfiguration.status, 200);
    assert.deepEqual(independentConfiguration.data.values, configuration.data.values);
  }
  let configuration;
  let agent;
  let deployed;
  let legacyTransport;
  if (options.provisionNativeAdmin) {
    // Use Create Agent's admission path. The worker owns Configuration creation,
    // transport credentials, exact Secret grants, and the initial deployment.
    const admitted = await adminRequest("POST", `/namespaces/${namespaceId}/agents/provision`, {
      ...launch.agent,
      requestId: `req_${randomUUID()}`,
      nativeAdmin: true,
      configuration: { kind: "agent", ...launch.configuration },
    });
    assert.equal(admitted.status, 202, JSON.stringify(admitted.error));
    const provisioned = await waitFor("native admin provisioning handoff", async () => {
      const result = await adminRequest("GET", admitted.data.provisioning.url);
      assert.equal(result.status, 200, JSON.stringify(result.error));
      assert.notEqual(result.data.status, "failed", JSON.stringify(result.data));
      return result.data.revisionId ? result.data : undefined;
    });
    agent = await adminRequest("GET", `/namespaces/${namespaceId}/agents/${provisioned.agentId}`);
    configuration = await adminRequest(
      "GET",
      `/namespaces/${namespaceId}/configurations/${provisioned.configurationId}`,
    );
    deployed = await adminRequest(
      "GET",
      `/namespaces/${namespaceId}/agents/${provisioned.agentId}/revisions/${provisioned.revisionId}`,
    );
    for (const response of [agent, configuration, deployed]) {
      assert.equal(response.status, 200, JSON.stringify(response.error));
    }
    assert.equal(configuration.data.generation, 1);
    await assertPresetIndependent(configuration);
    const revisions = await adminRequest(
      "GET",
      `/namespaces/${namespaceId}/agents/${agent.data.id}/revisions`,
    );
    assert.equal(revisions.status, 200, JSON.stringify(revisions.error));
    assert.deepEqual(
      revisions.data.map(({ id }) => id),
      [deployed.data.id],
    );
    const password = await resource("secret", `gateway-password-${hash(agent.data.id)}`, placement);
    const encodedPassword = asRecord(asRecord(password)?.data)?.["gateway-password"];
    assert.ok(typeof encodedPassword === "string", "The Gateway Secret must contain its password");
    gatewayPassword = Buffer.from(encodedPassword, "base64").toString("utf8");
    assert.ok(gatewayPassword.length > 0);
  } else {
    configuration = await request("POST", `/namespaces/${namespaceId}/configurations`, {
      kind: "agent",
      ...launch.configuration,
    });
    assert.equal(configuration.status, 201, JSON.stringify(configuration.error));
    assert.deepEqual(configuration.data.values, launchValues);
    if (Object.keys(secretBindings).length > 0) {
      assert.deepEqual(configuration.data.secretBindings, secretBindings);
    }
    agent = await request("POST", `/namespaces/${namespaceId}/agents`, {
      ...launch.agent,
      configurationId: configuration.data.id,
    });
    assert.equal(agent.status, 201, JSON.stringify(agent.error));
    assert.deepEqual(agent.data.harnessAuth, launch.agent.harnessAuth);
    assert.deepEqual(agent.data.credentialSources, launch.agent.credentialSources);
    await assertPresetIndependent(configuration);
    const provisionedGatewayPassword = await provisionAgentTransportSecret(
      directory,
      placement,
      agent.data.id,
      {
        gatewayPassword,
        legacyCombined: options.legacyRuntimeCredentials === true,
      },
    );
    assert.equal(provisionedGatewayPassword, gatewayPassword);
    const legacyTransportName = `openclaw-agent-transport-${hash(agent.data.id)}`;
    legacyTransport =
      options.legacyRuntimeCredentials === true
        ? await resource("secret", legacyTransportName, placement)
        : undefined;
    // The caller can operate the Agent's credentials, so its deploy writes the Agent
    // ServicePrincipal's operate grants. A deploy by a caller who cannot operate a source writes
    // none and is refused; tests/integration/postgres-default-users.test.ts covers that refusal.

    deployed = await request("POST", `/namespaces/${namespaceId}/agents/${agent.data.id}/deploy`);
    assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  }
  secretApi = { ...secretApi, configuration: configuration.data };
  const persistedAgent = await storedAgent(observerPool, namespaceId, agent.data.id);
  const fixtureProvider = apiConfiguration.drivers.compute.configuration.runtime.modelProvider ?? {
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
  };
  assert.ok(
    isDeepStrictEqual(deployed.data.harness, {
      id: harnessId,
      version: "1.0.0",
      mode,
      overrides: {},
      configuration:
        modelAuthentication.method === "codex_pat"
          ? {}
          : {
              modelProvider: {
                protocol: fixtureProvider.protocol,
                baseUrl: normalizeOpenAiBaseUrl(fixtureProvider.baseUrl),
                supportsStandaloneWebSearch: fixtureProvider.supportsStandaloneWebSearch === true,
              },
            },
    }),
    "deployed Harness descriptor must match the fixture's configured or default model provider",
  );
  assert.deepEqual(deployed.data.harnessAuth, agent.data.harnessAuth);
  assert.equal(Object.hasOwn(deployed.data, "serviceAccount"), false);
  for (const [description, response] of [
    ["Agent", agent],
    ["AgentRevision", deployed],
  ]) {
    assert.equal(
      JSON.stringify(response).includes(modelCredential),
      false,
      `the production ${description} response must never contain provider credential bytes`,
    );
  }

  await waitFor(`production ${mode} AgentRevision ${deployed.data.id} activation`, async () => {
    const observation = await request("GET", `/namespaces/${namespaceId}/agents/${agent.data.id}`);
    assert.equal(observation.status, 200);
    return observation.data.activeRevisionId === deployed.data.id ? observation.data : undefined;
  });
  await waitFor(`production worker completion of ${deployed.data.id}`, () => {
    inClusterWorker?.assertHealthy();
    return events.find(
      (event) =>
        event.event === "worker.completed" &&
        event.revisionId === deployed.data.id &&
        event.outcome === "success",
    );
  });
  // Guided provisioning deploys as the administrator through the worker, which writes its own
  // grants; only the caller's own deploy writes these.
  if (!options.provisionNativeAdmin) {
    for (const source of [
      secretApi.model,
      secretApi.probe,
      secretApi.sharedProbe,
      ...Object.values(slackSources ?? {}),
    ].filter(Boolean)) {
      await assertDeployGrant(observerPool, {
        namespaceId,
        agent: persistedAgent,
        resourceId: source.id,
        callerId: secretAssignmentPrincipalId,
        owner: options.defaultUser === true,
        resourceKind: source.ref.kind,
      });
    }
  }
  const observedRevision = await request(
    "GET",
    `/namespaces/${namespaceId}/agents/${agent.data.id}/revisions/${deployed.data.id}`,
  );
  assert.equal(observedRevision.status, 200, JSON.stringify(observedRevision.error));
  assert.deepEqual(observedRevision.data.harnessAuth, deployed.data.harnessAuth);
  if (secretApi !== undefined && secretApi.configuration.secretBindings !== undefined) {
    assert.deepEqual(observedRevision.data.secretBindings, secretApi.configuration.secretBindings);
  }
  assert.equal(
    JSON.stringify(events).includes(modelCredential),
    false,
    "production worker evidence must never contain provider credential bytes",
  );
  assert.equal(
    JSON.stringify(await resources("configmaps", placement)).includes(modelCredential),
    false,
    "production ConfigMaps must never contain provider credential bytes",
  );

  const gatewayServiceName = `gateway-${hash(agent.data.id)}`;
  const agentServiceName = `agent-${hash(agent.data.id)}`;
  const workloadAccounts =
    mode === "dedicated" ? [gatewayServiceName, agentServiceName] : [agentServiceName];
  for (const accountName of workloadAccounts) {
    const accountNamespace =
      accountName === gatewayServiceName && mode === "dedicated" ? gatewayPlacement : placement;
    const workloadSecretAccess = await kubectl(
      "auth",
      "can-i",
      "get",
      "secrets",
      "--namespace",
      accountNamespace,
      `--as=system:serviceaccount:${accountNamespace}:${accountName}`,
    ).catch(({ stdout }) => stdout);
    assert.equal(
      workloadSecretAccess.trim(),
      "no",
      "workload identity must not acquire Kubernetes Secret API access",
    );
  }
  const pods = await waitFor(`production ${mode} workload Pods`, async () => {
    const running = (await topologyPods({ placement, gatewayPlacement })).filter((pod) => {
      const conditions = asRecord(asRecord(pod)?.status)?.conditions;
      if (!Array.isArray(conditions)) {
        return false;
      }
      /** @type {readonly unknown[]} */
      const observedConditions = conditions;
      return observedConditions.some((condition) => {
        const fields = asRecord(condition);
        return fields?.type === "Ready" && fields.status === "True";
      });
    });
    return running.length === (mode === "dedicated" ? 2 : 1) ? running : undefined;
  });
  const workloadRole = (/** @type {unknown} */ pod) =>
    asRecord(asRecord(asRecord(pod)?.metadata)?.labels)?.["openclaw.dev/workload-role"];
  const gatewayPod = pods.find((pod) => workloadRole(pod) === "gateway");
  assert.ok(gatewayPod, "production execution must start the exact Agent-owned real gateway");
  const harnessPod = pods.find((pod) => workloadRole(pod) === "agent");
  await assertModelRuntimeProjection(
    harnessPod ?? gatewayPod,
    secretApi.model.ref,
    modelCredential,
    modelAuthentication.environmentName,
  );
  if (modelAuthentication.method === "codex_pat") {
    assert.ok(harnessPod, "A Codex PAT deployment requires its dedicated Harness Pod.");
    const harnessEnvironment =
      harnessPod.spec.containers.find(({ name }) => name === "agent")?.env ?? [];
    assert.equal(harnessEnvironment.filter(({ name }) => name === "CODEX_ACCESS_TOKEN").length, 1);
    assert.equal(
      harnessEnvironment.find(({ name }) => name === "CODEX_LOGIN_MODE")?.value,
      "codex_pat",
    );
    assert.ok(
      ![...(harnessPod.spec.containers ?? []), ...(harnessPod.spec.initContainers ?? [])].some(
        (container) => (container.env ?? []).some(({ name }) => name === "OPENAI_API_KEY"),
      ),
      "A Codex PAT Harness must not receive an OpenAI API key.",
    );
  }
  if (mode === "dedicated") {
    assert.ok(
      ![...(gatewayPod.spec.containers ?? []), ...(gatewayPod.spec.initContainers ?? [])].some(
        (container) =>
          (container.env ?? []).some(({ name }) =>
            ["OPENAI_API_KEY", "CODEX_ACCESS_TOKEN"].includes(name),
          ),
      ),
      "The Gateway must not receive a Harness model credential.",
    );
  }
  if (slack !== undefined) {
    const gatewayContainer = gatewayPod.spec.containers[0];
    for (const name of ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]) {
      const ref = gatewayContainer.env.find((entry) => entry.name === name).valueFrom.secretKeyRef;
      assertRequiredSecretKeyRef(ref, {
        name: `gateway-secrets-${hash(agent.data.id)}-${hash(deployed.data.id)}`,
        key: name,
      });
    }
    if (harnessPod !== undefined) {
      assert.equal(
        harnessPod.spec.containers.some((container) =>
          (container.env ?? []).some(({ name }) =>
            ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"].includes(name),
          ),
        ),
        false,
        "channel Secrets must stay out of the dedicated Codex workload",
      );
    }
  }
  const gatewayVersion = (
    await kubectl(
      "exec",
      gatewayPod.metadata.name,
      "--namespace",
      gatewayPlacement,
      "--",
      "node",
      "/app/openclaw.mjs",
      "--version",
    )
  ).trim();
  assert.ok(gatewayVersion, "production gateway image must contain the real OpenClaw executable");
  if (process.env.OCC_TEST_KUBERNETES_OPENCLAW_VERSION) {
    assert.ok(gatewayVersion.includes(process.env.OCC_TEST_KUBERNETES_OPENCLAW_VERSION));
  }
  context.diagnostic(`${mode}: ${gatewayVersion}`);
  assert.equal(
    deployed.data.configuration.agents.defaults.model,
    modelReference,
    "the admitted revision must retain its original model reference",
  );
  const expectedGatewayModel =
    mode === "dedicated" && harnessId === "codex" && modelAuthentication.method === "api_key"
      ? `codex/openai-compatible/${providerModel}`
      : modelReference;
  await assertGatewayEffectiveDefaultModel(
    context,
    { mode, placement, gatewayPlacement, gatewayPod },
    expectedGatewayModel,
  );

  if (legacyTransport !== undefined) {
    const retained = await resource("secret", legacyTransport.metadata.name, placement);
    const password = await resource("secret", `gateway-password-${hash(agent.data.id)}`, placement);
    assert.equal(retained.metadata.uid, legacyTransport.metadata.uid);
    assert.deepEqual(retained.data, legacyTransport.data);
    assert.deepEqual(Object.keys(password.data), ["gateway-password"]);
    assert.equal(password.data["gateway-password"], retained.data["gateway-password"]);
    context.diagnostic(
      "legacy combined credentials retained their UID and bytes; the real worker delivered the separate Gateway password source",
    );
  }

  const startGatewayForward = () =>
    options.gatewayPort === undefined
      ? startPortForward(gatewayPlacement, gatewayServiceName)
      : startPortForwardTarget(
          gatewayPlacement,
          `service/${gatewayServiceName}`,
          `${options.gatewayPort}:8080`,
        );
  if (slack === undefined) {
    forwarding = await startGatewayForward();
  }
  const restartControllerApi = async () => {
    if (workspaceGateway !== undefined) {
      const restarted = await restartInClusterApi();
      controllerUrl = restarted.url;
      controllerApiPod = restarted.pod;
      adminRequest = await requestFactory(credentials);
      request = adminRequest;
      return;
    }
    const previousUrl = controllerUrl;
    await productionApp.close();
    productionApp = await composeProduction({
      mode: "production",
      host: "127.0.0.1",
      databaseUrl,
      authSecret,
      authBaseURL: controllerAuthBaseURL,
      nativeAdmin,
      drivers,
    });
    if (previousUrl !== undefined) {
      await productionApp.listen({
        host: "127.0.0.1",
        port: Number(new URL(previousUrl).port),
      });
      controllerUrl = previousUrl;
    }
    adminRequest = await requestFactory(credentials);
    request = adminRequest;
  };
  const topologyAgent = asRecord(agent)?.data;
  const topologyRevision = asRecord(deployed)?.data;
  /** @type {unknown} */
  const topologyHarnessId = harnessId;
  return {
    mode,
    harnessId: topologyHarnessId,
    modelAuthenticationMethod: modelAuthentication.method,
    protectedModelCredential: modelAuthentication.credential,
    placement,
    gatewayPlacement,
    namespaceId,
    installation: activeInstallation,
    platformNamespace,
    channelEgress: managedChannelEgress,
    gatewayImage,
    workspaceGateway,
    get controllerApiPod() {
      return controllerApiPod;
    },
    workspaceRequest,
    publicGithubRead,
    approvedClient,
    controllerAccount: controller.account,
    controllerTenantRole: controller.tenantRole,
    apiSecretRole: controller.apiSecretRole,
    apiAccount: controller.apiAccount,
    kubernetesNamespaceName,
    adminRequest: (...args) => adminRequest(...args),
    request: (...args) => request(...args),
    restartControllerApi,
    async upgradeInstallation() {
      assert.ok(
        options.upgrade && activeInClusterControllers,
        "only the explicit old-to-new fixture may replace controller software",
      );
      const before = await activeInClusterControllers.imageReceipt();
      const port = await activeInClusterControllers.stop();
      const candidate = {
        controller: process.env.OCC_TEST_PRODUCTION_CONTROLLER_IMAGE,
        runtime: process.env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE ?? runtimeImage,
      };
      assert.notEqual(
        candidate.controller,
        controllerImage,
        "upgrade must replace the old controller image",
      );
      const candidateInitialization = await initializeNativeUpgradeInstallation(context, {
        image: options.upgrade.initializerImages.candidate,
        migrationUrl: options.upgrade.migrationUrl,
        databaseUrl,
        email: credentials.email,
        authSecret,
        authBaseURL: controllerAuthBaseURL,
        agentDomain: nativeAdmin.domain,
        installationName,
        expectedInstallationId: activeInstallation.id,
      });
      const next = structuredClone(apiConfiguration);
      // This is an operator Installation image configuration change. Agent
      // configuration and browser credentials are changed only by normal deploy.
      next.drivers.compute.configuration.images.gateway = candidate.runtime;
      next.drivers.compute.configuration.images.agent = candidate.runtime;
      activeInClusterControllers = await startInClusterControllers(context, {
        apiConfiguration: next,
        authBaseURL: controllerAuthBaseURL,
        controller,
        controllerImage: candidate.controller,
        databaseUrl,
        databaseAddress,
        controllerPort: port,
        controlPlaneAuditEnabled: options.controlPlaneAuditEnabled,
        events,
        nativeAdminDomain: nativeAdmin.domain,
        nativeAdminEnabled: nativeAdmin.enabled,
        oidc,
        platformNamespace,
        installationSecretNamespace,
        workerOptions,
        workspaceGateway,
      });
      inClusterWorker = activeInClusterControllers.worker;
      controllerApiPod = activeInClusterControllers.pod;
      controllerUrl = activeInClusterControllers.url;
      restartInClusterApi = activeInClusterControllers.restart;
      adminRequest = await requestFactory(credentials);
      request = adminRequest;
      assert.equal((await platformState.loadInstallation()).id, activeInstallation.id);
      const after = await activeInClusterControllers.imageReceipt();
      assert.ok(after.every((pod) => before.every((old) => old.uid !== pod.uid)));
      return {
        before,
        after,
        initialization: {
          baseline: baselineInitialization.receipt,
          candidate: candidateInitialization.receipt,
        },
      };
    },
    controllerImageReceipt: () => activeInClusterControllers.imageReceipt(),
    stopWorkerObservation: () => inClusterWorker?.stopObservation(),
    events,
    agent: topologyAgent,
    persistedAgent,
    revision: topologyRevision,
    gatewayServiceName,
    agentServiceName,
    gatewayPod,
    harnessPod,
    loggingObservationStartedAt,
    gatewayPassword,
    controllerUrl,
    controllerAuthBaseURL,
    nativeAdmin,
    credentials,
    directory,
    gatewayUrl: forwarding?.url,
    async refreshGatewayUrl() {
      // kubectl selects one Pod; a gateway restart invalidates the previous tunnel.
      await forwarding?.stop();
      forwarding = await startGatewayForward();
      return forwarding.url;
    },
    observerPool,
    secretApi,
    slackSources,
  };
}

async function inspectWorkloadEnvironment(namespace, pod) {
  const script = `const keys=${JSON.stringify([
    "OPENAI_API_KEY",
    secretRotationProbe,
    "APP_SERVER_TOKEN",
    "APP_SERVER_URL",
    "OPENCLAW_GATEWAY_PASSWORD",
  ])};process.stdout.write(JSON.stringify(Object.fromEntries(keys.map(k=>[k,Object.hasOwn(process.env,k)]))))`;
  return JSON.parse(
    await kubectl("exec", pod, "--namespace", namespace, "--", "node", "-e", script),
  );
}

async function inspectEnvironmentValue(namespace, pod, name, expected) {
  // Expected values can be provider credentials; keep them out of exec arguments and diagnostics.
  const script = String.raw`
    try {
      const { name, expected } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.stdout.write(JSON.stringify({
        present: Object.hasOwn(process.env, name),
        matches: process.env[name] === expected,
      }));
    } catch {
      process.stderr.write("Workload environment comparison failed.");
      process.exitCode = 1;
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      "kubectl",
      kubectlArguments([
        "exec",
        "--stdin",
        pod,
        "--namespace",
        namespace,
        "--",
        "node",
        "-e",
        script,
      ]),
      { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000, killSignal: "SIGKILL" },
    );
    let stdout = "";
    const fail = () => {
      child.kill("SIGKILL");
      reject(new Error("Workload environment inspection failed."));
    };
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 1024) {
        fail();
      }
    });
    child.once("close", (code) => {
      if (code !== 0) {
        return fail();
      }
      try {
        const result = JSON.parse(stdout);
        if (typeof result.present !== "boolean" || typeof result.matches !== "boolean") {
          return fail();
        }
        resolve({ present: result.present, matches: result.matches });
      } catch {
        fail();
      }
    });
    child.stdin.end(JSON.stringify({ name, expected }));
  });
}

async function inspectProjectedIdentity(namespace, pod) {
  const script =
    'const fs=require("node:fs");const p="/var/run/secrets/openclaw/service-principal/token";if(!fs.existsSync(p)){process.stdout.write("null");process.exit(0)}const c=JSON.parse(Buffer.from(fs.readFileSync(p,"utf8").split(".")[1],"base64url"));process.stdout.write(JSON.stringify({subject:c.sub,audience:c.aud}))';
  return JSON.parse(
    await kubectl("exec", pod, "--namespace", namespace, "--", "node", "-e", script),
  );
}

async function assertDeniedConnection(namespace, pod, targetIp, port = deniedPort) {
  const script = String.raw`
    const socket = require("node:net").createConnection(
      { host: ${JSON.stringify(targetIp)}, port: ${port}, timeout: 3500 },
      () => { process.stdout.write("ALLOWED"); socket.destroy(); },
    );
    socket.on("timeout", () => { process.stdout.write("DENIED"); socket.destroy(); });
    socket.on("error", () => { process.stdout.write("DENIED"); });
  `;
  const outcome = await kubectl("exec", pod, "--namespace", namespace, "--", "node", "-e", script);
  assert.equal(outcome, "DENIED", "enforced production tenant policies must deny this destination");
}

async function assertUnauthorizedCodexSocket(topology) {
  const script = String.raw`
    const { randomBytes } = require("node:crypto");
    const request = require("node:http").request(
      process.env.APP_SERVER_URL.replace(/^ws:/, "http:"),
      { headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
      } },
    );
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      process.stdout.write("101");
    });
    request.on("response", (response) => {
      response.resume();
      process.stdout.write(String(response.statusCode));
    });
    request.on("error", (error) => {
      process.stderr.write(String(error));
      process.exitCode = 1;
    });
    request.end();
  `;
  const status = await kubectl(
    "exec",
    topology.gatewayPod.metadata.name,
    "--namespace",
    topology.gatewayPlacement,
    "--",
    "node",
    "-e",
    script,
  );
  assert.ok(["401", "403"].includes(status), `unauthorized Codex WebSocket returned ${status}`);
}

/** @param {import("./harness-topology-otel.ts").ModelTurnTopology} topology */
async function assertActualModelTurn(topology) {
  topology.gatewayUrl = await topology.refreshGatewayUrl();
  const nonce = `OCC-K3D-${topology.mode.toUpperCase()}-${randomUUID()}`;
  try {
    if (topology.mode === "dedicated" && topology.harnessId === "openclaw") {
      await assertNativeWorkerTurn(topology);
      return;
    }
    await assertGatewayModelTurn({
      gatewayUrl: topology.gatewayUrl,
      gatewayPassword: topology.gatewayPassword,
      nonce,
      secrets: [topology.protectedModelCredential()],
    });
    if (topology.mode === "dedicated" && process.env.OCC_TEST_CODEX_OPENAI_BASE_URL !== undefined) {
      // A Gateway turn, unlike a direct app-server call, exercises OpenClaw's
      // model resolver. Native records must retain the endpoint provider and full ID.
      /** @type {unknown} */
      const rollouts = await codexRollouts(topology, nonce);
      assert.ok(Array.isArray(rollouts), "Native Codex rollouts must be an array");
      /** @type {readonly unknown[]} */
      const nativeRollouts = rollouts;
      const matchingRollouts = nativeRollouts.filter((rollout) => {
        const text = asRecord(rollout)?.text;
        assert.ok(typeof text === "string", "A native Codex rollout must contain its text");
        return text.includes(nonce);
      });
      assert.ok(
        matchingRollouts.length > 0,
        "the real Gateway turn must reach the native Codex thread",
      );
      for (const rollout of matchingRollouts) {
        assertCustomCodexModelSelection(rollout);
      }
    }
  } catch (error) {
    await reportFailedModelTurn(topology, error, {
      readSecret: ({ name, namespace }) => resource("secret", name, namespace),
      readLogs: ({ name, namespace }) =>
        kubectl("logs", name, "--namespace", namespace, "--tail=100"),
    });
  }
}

async function assertNativeWorkerTurn(topology) {
  const sessionKey = `agent:main:native-worker-${randomUUID()}`;
  const proofName = `.oce-native-worker-proof-${randomUUID()}.json`;
  const nonce = `OCC-NATIVE-WORKER-${randomUUID()}`;
  const session = await gatewayCall(topology, "sessions.create", {
    key: sessionKey,
    agentId: "main",
    model: `openai/${providerModel}`,
    label: "native worker proof",
    worktree: true,
    worktreeSource: "empty",
  });
  assert.equal(session.key, sessionKey);
  await gatewayCall(topology, "sessions.dispatch", {
    key: sessionKey,
    profileId: "dedicated-native",
  });
  const proofCommand = `node -e '${[
    'const fs=require("node:fs")',
    `fs.writeFileSync(${JSON.stringify(proofName)},JSON.stringify({pid:process.pid,ppid:process.ppid,OPENAI_API_KEY:"OPENAI_API_KEY" in process.env,OPENCLAW_WORKER_NATIVE_INFERENCE_STARTUP:"OPENCLAW_WORKER_NATIVE_INFERENCE_STARTUP" in process.env}))`,
  ].join(";")}'`;
  const response = await requestDedicatedAgentTurn(
    topology,
    sessionKey,
    [
      `Use the exec tool to run exactly this command: ${proofCommand}`,
      `Then use the read tool to read ${proofName}. After both tools succeed, reply with exactly ${nonce}.`,
    ].join(" "),
  );
  assert.match(response, new RegExp(nonce));
  const history = await gatewayCall(topology, "chat.history", { sessionKey, limit: 20 });
  const toolResults = history.messages.filter(({ role }) => role === "toolResult");
  assert.ok(
    toolResults.some(({ toolName, isError }) => toolName === "exec" && isError === false),
    "the authoritative Gateway transcript must contain successful worker exec",
  );
  assert.ok(
    toolResults.some(({ toolName, isError }) => toolName === "read" && isError === false),
    "the authoritative Gateway transcript must contain successful worker read",
  );
  const remoteWorkspaceDir = history.sessionInfo?.placement?.remoteWorkspaceDir;
  assert.equal(typeof remoteWorkspaceDir, "string");
  // A successful turn can race a Deployment replacement; inspect the durable
  // workspace through the current ready Harness rather than a stale Pod name.
  const matches = (
    await kubectlInReadyAgentPod(
      topology,
      "find",
      remoteWorkspaceDir,
      "-name",
      proofName,
      "-type",
      "f",
      "-print",
    )
  )
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean);
  assert.equal(matches.length, 1, "the exec proof must exist in the native worker workspace");
  const proof = JSON.parse(await kubectlInReadyAgentPod(topology, "cat", matches[0]));
  assert.equal(Number.isInteger(proof.pid) && proof.pid > 1, true);
  assert.equal(Number.isInteger(proof.ppid) && proof.ppid > 1, true);
  assert.equal(proof.OPENAI_API_KEY, false, "tool processes must not inherit the provider key");
  assert.equal(
    proof.OPENCLAW_WORKER_NATIVE_INFERENCE_STARTUP,
    false,
    "tool processes must not inherit the native inference startup carrier",
  );
}

// Exercise the regular Secret -> Agent draft -> deployment -> worker -> native startup path.
// The failure log distinguishes rejected native authentication from ordinary startup latency.
async function assertInvalidHarnessAuthStaysUnready(context, topology, options = {}) {
  const namespaceId = topology.agent.namespaceId;
  const agentPath = `/namespaces/${namespaceId}/agents/${topology.agent.id}`;
  const validBinding = structuredClone(topology.agent.harnessAuth);
  const predecessor = structuredClone(topology.revision);
  const invalidKey = `sk-invalid-harness-auth-${randomUUID()}`;
  const enrollModel =
    validBinding.method === "credential_source" ? createApiStaticSource : createApiSecret;
  const invalidSecret = await enrollModel(
    topology.request,
    namespaceId,
    "invalid-model-key",
    invalidKey,
  );
  await Promise.all(
    [topology.secretApi.assignmentPrincipalId, topology.persistedAgent.servicePrincipalId].map(
      (principalId) =>
        grantCredentialOperate(
          topology.observerPool,
          namespaceId,
          principalId,
          invalidSecret.id,
          invalidSecret.ref.kind,
        ),
    ),
  );
  const rebound = await topology.request("PATCH", agentPath, {
    configurationId: topology.agent.configurationId,
    ...topologyModelBindings(invalidSecret.ref),
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
  });
  assertNoSecretMaterial(rebound, [invalidKey], "invalid-key binding response");
  assert.equal(rebound.status, 200, JSON.stringify(rebound.error));
  const serviceName =
    topology.mode === "dedicated" ? topology.agentServiceName : topology.gatewayServiceName;
  const candidate = await topology.request("POST", `${agentPath}/deploy`);
  assertNoSecretMaterial(candidate, [invalidKey], "invalid-key deployment response");
  assert.equal(candidate.status, 202, JSON.stringify(candidate.error));
  assert.deepEqual(candidate.data.harnessAuth, rebound.data.harnessAuth);
  const rejectedPod = await waitFor(
    `native authentication rejection for ${candidate.data.id}`,
    async () => {
      const pod = (await topologyPods(topology)).find(
        (pod) =>
          pod.metadata.deletionTimestamp === undefined &&
          pod.metadata.labels?.["openclaw.dev/agent"] === topology.agent.id &&
          (topology.mode === "dedicated"
            ? pod.metadata.labels?.["openclaw.dev/workload-role"] === "agent" &&
              pod.metadata.labels?.["openclaw.dev/revision"] === candidate.data.id
            : pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
              gatewayConsumesRevision(pod, topology.agent.id, candidate.data.id)),
      );
      if (!pod?.status.containerStatuses?.some(({ state }) => state?.running)) {
        return undefined;
      }
      let logs;
      try {
        logs = await kubectl(
          "logs",
          pod.metadata.name,
          "--namespace",
          pod.metadata.namespace,
          "--tail=100",
        );
      } catch (error) {
        // A Pod can be replaced between observation and log retrieval; wait for its successor.
        if (/NotFound|not found|PodInitializing|ContainerCreating/.test(error.stderr ?? "")) {
          return undefined;
        }
        throw error;
      }
      assertNoSecretMaterial(
        logs,
        [invalidKey, process.env.OPENAI_API_KEY],
        "failed native authentication logs",
      );
      if (!logs.includes("Harness model authentication probe failed.")) {
        return undefined;
      }
      assert.equal(
        pod.status.conditions?.some(({ type, status }) => type === "Ready" && status === "True"),
        false,
      );
      await assertModelRuntimeProjection(pod, invalidSecret.ref, invalidKey);
      return pod;
    },
    120_000,
  );
  await waitFor(
    `unready candidate ${candidate.data.id} worker observation`,
    () =>
      topology.events.find(
        (event) =>
          event.event === "worker.completed" &&
          event.revisionId === candidate.data.id &&
          event.outcome === "pending" &&
          (event.code === "REVISION_INCOMPLETE" ||
            (topology.mode === "embedded" && event.code === "REVISION_FINALIZATION_INCOMPLETE")),
      ),
    60_000,
  );
  assertNoSecretMaterial(topology.events, [invalidKey], "failed candidate worker events");
  const active = await topology.request("GET", agentPath);
  assert.equal(active.status, 200);
  if (topology.mode === "dedicated") {
    assert.equal(active.data.activeRevisionId, predecessor.id);
    // Dedicated RWO replacement stops the predecessor before preparing its successor.
    const currentPods = await topologyPods(topology);
    for (const previousPod of [topology.gatewayPod, topology.harnessPod]) {
      assert.equal(
        currentPods.some(({ metadata }) => metadata.uid === previousPod.metadata.uid),
        false,
        "exclusive replacement must stop predecessor Pods before preparing its successor",
      );
    }
  } else {
    // Embedded activation publishes the revision before replacing the shared
    // gateway. Failed native startup keeps that replacement unready, with no rollback.
    assert.equal(active.data.activeRevisionId, candidate.data.id);
    const gateways = (await topologyPods(topology)).filter(
      ({ metadata }) =>
        metadata.labels?.["openclaw.dev/agent"] === topology.agent.id &&
        metadata.labels?.["openclaw.dev/workload-role"] === "gateway",
    );
    assert.equal(
      gateways.some(({ metadata }) => metadata.uid === topology.gatewayPod.metadata.uid),
      false,
    );
    assert.equal(gateways.length, 1);
    assert.equal(gateways[0].metadata.uid, rejectedPod.metadata.uid);
  }
  const currentService = await resource("service", serviceName, topology.placement);
  if (topology.mode === "dedicated") {
    // With the predecessor drained, preparation selects the candidate before
    // readiness; the EndpointSlice checks below ensure invalid auth cannot serve.
    assert.deepEqual(currentService.spec.selector, {
      "app.kubernetes.io/name": `${serviceName}-rev-${hash(candidate.data.id)}`,
      "openclaw.dev/namespace": topology.agent.namespaceId,
      "openclaw.dev/agent": topology.agent.id,
      "openclaw.dev/revision": candidate.data.id,
      "openclaw.dev/workload-role": "agent",
      "openclaw.dev/network-profile": "broad-egress-v1",
    });
  } else {
    assert.deepEqual(
      currentService.spec.selector,
      {
        "app.kubernetes.io/name": topology.gatewayServiceName,
        "openclaw.dev/namespace": topology.agent.namespaceId,
        "openclaw.dev/agent": topology.agent.id,
        "openclaw.dev/workload-role": "gateway",
      },
      "failed authentication must keep the Service scoped to the exact Agent Gateway",
    );
  }
  const slices = await resources("endpointslices", topology.placement);
  assert.equal(
    slices
      .filter(({ metadata }) => metadata.labels?.["kubernetes.io/service-name"] === serviceName)
      .flatMap(({ endpoints }) => endpoints ?? [])
      .some(
        (endpoint) =>
          endpoint.targetRef?.uid === rejectedPod.metadata.uid &&
          endpoint.conditions?.ready !== false,
      ),
    false,
    "the rejected candidate must never become a serving endpoint",
  );
  if (topology.mode === "dedicated") {
    await waitFor(
      "failed dedicated replacement leaves no ready Harness endpoint",
      async () => {
        const currentSlices = await resources("endpointslices", topology.placement);
        return currentSlices
          .filter(({ metadata }) => metadata.labels?.["kubernetes.io/service-name"] === serviceName)
          .flatMap(({ endpoints }) => endpoints ?? [])
          .every((endpoint) => endpoint.conditions?.ready === false);
      },
      60_000,
    );
  } else {
    assert.equal(
      slices
        .filter(({ metadata }) => metadata.labels?.["kubernetes.io/service-name"] === serviceName)
        .flatMap(({ endpoints }) => endpoints ?? [])
        .some((endpoint) => endpoint.conditions?.ready !== false),
      false,
      "failed embedded cutover leaves no ready gateway endpoint",
    );
  }
  const retained = await topology.request("DELETE", credentialPath(invalidSecret.ref));
  assertNoSecretMaterial(retained, [invalidKey], "referenced invalid source deletion response");
  assert.equal(retained.status, 409, "draft and pending deployment retain their exact auth source");
  const historical = await topology.request("GET", `${agentPath}/revisions/${predecessor.id}`);
  assert.equal(historical.status, 200);
  assert.deepEqual(historical.data.harnessAuth, predecessor.harnessAuth);
  if (options.recover === false) {
    return { revision: candidate.data, rejectedPod };
  }
  const restored = await topology.request("PATCH", agentPath, {
    configurationId: topology.agent.configurationId,
    harnessAuth: validBinding,
    credentialSources: topology.agent.credentialSources,
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.error));
  const recovery = await topology.request("POST", `${agentPath}/deploy`);
  assert.equal(recovery.status, 202, JSON.stringify(recovery.error));
  await waitFor(`valid authentication recovery ${recovery.data.id}`, async () => {
    const observed = await topology.request("GET", agentPath);
    assert.equal(observed.status, 200);
    return observed.data.activeRevisionId === recovery.data.id ? observed.data : undefined;
  });
  await waitFor(`valid recovery ${recovery.data.id} worker completion`, () =>
    topology.events.find(
      (event) =>
        event.event === "worker.completed" &&
        event.revisionId === recovery.data.id &&
        event.outcome === "success",
    ),
  );
  topology.gatewayPod = await waitForReadyGatewayPod(topology, recovery.data.id);
  if (topology.mode === "dedicated") {
    topology.harnessPod = await waitForReadyAgentPod(
      topology,
      recovery.data.id,
      topology.harnessPod.metadata.uid,
    );
    assert.equal(
      (await topologyPods(topology)).some(
        ({ metadata }) => metadata.uid === rejectedPod.metadata.uid,
      ),
      false,
      "exclusive recovery must stop the rejected Harness before activating its successor",
    );
  }
  topology.agent = restored.data;
  topology.revision = recovery.data;
  assert.deepEqual(recovery.data.harnessAuth, validBinding);
  await assertActualModelTurn(topology);
  context.diagnostic(
    topology.mode === "dedicated"
      ? "dedicated: predecessor stopped; invalid-key candidate stayed unready; valid binding recovered"
      : "embedded: invalid-key replacement left the shared gateway unavailable; valid redeploy recovered",
  );
}

async function deploymentStatus(topology, revisionId) {
  const response = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/deployments/${revisionId}`,
  );
  assert.equal(response.status, 200, JSON.stringify(response.error));
  assertNoSecretMaterial(
    response,
    secretApiProtectedValues(topology, [process.env.OPENAI_API_KEY]),
    "deployment status response",
  );
  return response.data;
}

async function deleteRevisionPods(topology, revisionId) {
  const pods = (await topologyPods(topology)).filter((pod) => {
    const { metadata } = pod;
    if (
      metadata.deletionTimestamp !== undefined ||
      metadata.labels?.["openclaw.dev/agent"] !== topology.agent.id
    ) {
      return false;
    }
    if (metadata.labels?.["openclaw.dev/workload-role"] === "agent") {
      return metadata.labels?.["openclaw.dev/revision"] === revisionId;
    }
    return (
      metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
      gatewayConsumesRevision(pod, topology.agent.id, revisionId)
    );
  });
  await Promise.all(
    pods.map((pod) =>
      kubectl(
        "delete",
        "pod",
        pod.metadata.name,
        "--namespace",
        pod.metadata.namespace,
        "--wait=true",
        "--timeout=90s",
      ),
    ),
  );
  return pods;
}

async function assertStartupFailureDeploymentStatusDurable(context, topology, options = {}) {
  const plugins = options.pluginsEnabled
    ? {
        [startupFailurePluginId]: { enabled: true, toolDefaults: { approval: "provider_default" } },
      }
    : {};
  const failure = await assertInvalidHarnessAuthStaysUnready(context, topology, {
    plugins,
    recover: false,
  });
  const failed = await waitFor("durable terminal authentication failure", async () => {
    const status = await deploymentStatus(topology, failure.revision.id);
    assert.notEqual(status.status, "succeeded", "invalid credentials must never succeed");
    return status.status === "failed" ? status : undefined;
  });
  assert.deepEqual(
    Object.keys(failed).sort(),
    [
      "agentId",
      "cleanup",
      "deploymentId",
      "error",
      "namespaceId",
      "progress",
      "status",
      "warnings",
    ],
    "deployment status must use the approved durable status shape",
  );
  // No earlier revision retired, so no repository cleanup exists for this deployment (#1994).
  assert.equal(failed.cleanup, null);
  assert.equal(failed.deploymentId, failure.revision.id);
  assert.equal(failed.namespaceId, topology.agent.namespaceId);
  assert.equal(failed.agentId, topology.agent.id);
  assert.equal(failed.status, "failed");
  assert.equal(
    failed.progress,
    null,
    "terminal deployment status must not expose pending progress",
  );
  assert.equal(failed.error.code, "RUNTIME_AUTHENTICATION_FAILED");
  assert.equal(typeof failed.error.message, "string");
  assert.ok(Array.isArray(failed.warnings));
  const deletedPods = await deleteRevisionPods(topology, failure.revision.id);
  assert.ok(
    deletedPods.length > 0,
    "durability proof must delete the failed native Pod before re-reading deployment status",
  );
  const afterPodDeletion = await deploymentStatus(topology, failure.revision.id);
  assert.deepEqual(
    afterPodDeletion,
    failed,
    "failed deployment status must survive native Pod deletion and restart opportunities",
  );
  for (let restart = 1; restart <= 2; restart += 1) {
    await topology.restartControllerApi();
    const afterControllerRestart = await deploymentStatus(topology, failure.revision.id);
    assert.deepEqual(
      afterControllerRestart,
      failed,
      `failed deployment status must survive controller API restart ${restart}`,
    );
  }
  context.diagnostic(
    `startup failure durability: ${failure.revision.id} plugins ${
      options.pluginsEnabled ? "enabled" : "disabled"
    } retained ${failed.error.code}`,
  );
}

function harnessWorkspaceClaimName(agentId) {
  return `workspace-${hash(agentId)}`;
}

function sharedVolumeClaimName(pod) {
  return pod.spec.volumes?.find(({ name }) => name === sharedWorkspaceVolumeName)
    ?.persistentVolumeClaim?.claimName;
}

function sharedVolumeSubPaths(pod) {
  // Node identity shares the Harness claim under its own Agent subpath, outside task files.
  return (pod.spec.containers[0].volumeMounts ?? [])
    .filter(
      ({ name, mountPath }) =>
        name === sharedWorkspaceVolumeName && mountPath !== "/home/node/.openclaw-node",
    )
    .map(({ subPath }) => subPath)
    .sort();
}

function assertPrivateStateInitContainer(pod, { embeddedGatewayOwner = false } = {}) {
  const main = pod.spec.containers[0];
  const [init, owner] = pod.spec.initContainers ?? [];
  const { runAsUser, runAsGroup, fsGroup } = pod.spec.securityContext;
  // An embedded gateway with no Secret environment also records its owner key (#2633), in a
  // second init that mounts only its two in-memory volumes and no Agent-controlled state.
  assert.deepEqual(
    pod.spec.initContainers?.map(({ name }) => name),
    ["prepare-private-state", ...(embeddedGatewayOwner ? ["prepare-embedded-gateway-owner"] : [])],
    "runtime gateway and Codex Pods must prepare private /home/node state exactly once",
  );
  if (embeddedGatewayOwner) {
    assert.equal(owner.image, main.image);
    assert.deepEqual(owner.volumeMounts, [
      { name: "gateway-owner-key", mountPath: "/run/oce-gateway-owner-key" },
      { name: "gateway-owner-start", mountPath: "/run/oce-gateway-owner-start" },
    ]);
    assert.deepEqual(owner.securityContext, {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
  }
  assert.equal(init.image, main.image, "private-state init must use the main workload image");
  assert.deepEqual(
    [
      init.volumeMounts,
      init.env ?? [],
      init.envFrom ?? [],
      init.securityContext,
      { runAsUser, runAsGroup, fsGroup },
    ],
    [
      [
        { name: "runtime-state", mountPath: "/runtime-state" },
        { name: "runtime-temporary", mountPath: "/runtime-temporary" },
        ...(pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway"
          ? [{ name: "openclaw-gateway-state", mountPath: "/gateway-state" }]
          : [{ name: "openclaw-workspace", mountPath: "/harness-workspace-state" }]),
      ],
      [],
      [],
      {
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: ["ALL"] },
      },
      { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
    ],
  );
}

async function assertScopedTenantPvcAccess(topology) {
  const verbs = ["get", "create", "patch", "delete", "list", "update"];
  assert.deepEqual(
    await Promise.all(
      verbs.map((verb) =>
        kubectl(
          "auth",
          "can-i",
          verb,
          "persistentvolumeclaims",
          "--namespace",
          topology.placement,
          `--as=system:serviceaccount:${topology.platformNamespace}:${topology.controllerAccount}`,
        ).then(
          (stdout) => stdout.trim(),
          ({ stdout }) => stdout.trim(),
        ),
      ),
    ),
    ["yes", "yes", "yes", "yes", "no", "no"],
    "the scoped tenant controller must receive only the four required PVC verbs",
  );
}

async function assertDedicatedWorkspaceResources(topology) {
  await assertScopedTenantPvcAccess(topology);
  const claimName = harnessWorkspaceClaimName(topology.agent.id);
  const claim = await resource("persistentvolumeclaim", claimName, topology.placement);
  assert.deepEqual(
    [claim.spec.accessModes, claim.spec.resources.requests.storage, claim.status.phase],
    [["ReadWriteOnce"], harnessWorkspaceClaimSize, "Bound"],
    "the Agent-owned Harness workspace PVC must be bound with the expected spec",
  );
  assert.deepEqual(
    [sharedVolumeClaimName(topology.gatewayPod), sharedVolumeClaimName(topology.harnessPod)],
    [undefined, claimName],
    "only Harness may mount the workspace claim",
  );
  assert.deepEqual(
    [sharedVolumeSubPaths(topology.gatewayPod), sharedVolumeSubPaths(topology.harnessPod)],
    [[], harnessWorkspaceSubPaths],
  );
  return claim;
}

// The image enters through chat.send, so persistence must retain real application media.
const continuityImage =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPQqLhEU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAPHFyEwoyF0pAAAAAElFTkSuQmCC";
const gatewayPrivatePaths = [
  ["state", "/home/node/.openclaw/state"],
  // Client migration receipts refer to the retained Gateway database (#3041).
  ["client", "/home/node/.openclaw/client"],
  ["agent", "/home/node/.openclaw/agents/main/agent"],
  ["media", "/home/node/.openclaw/media"],
  ["worktrees", "/home/node/.openclaw/worktrees"],
  ["worktree-sources", "/home/node/.openclaw/worktree-sources"],
  ["skill-library", "/home/node/.openclaw/skill-library"],
];

async function assertGatewayPrivateResources(topology) {
  const name = `gateway-state-${hash(topology.agent.id)}`;
  const claim = await resource("persistentvolumeclaim", name, topology.gatewayPlacement);
  assert.deepEqual(
    [
      claim.spec.accessModes,
      claim.spec.resources.requests.storage,
      claim.spec.storageClassName,
      claim.status.phase,
    ],
    [["ReadWriteOnce"], "10Gi", "local-path", "Bound"],
  );
  assert.equal(claim.metadata.labels["openclaw.dev/agent"], topology.agent.id);
  assert.equal(claim.metadata.annotations["openclaw.dev/namespace-id"], topology.agent.namespaceId);
  assert.deepEqual(
    topology.gatewayPod.spec.volumes.find(({ name }) => name === "openclaw-gateway-state"),
    { name: "openclaw-gateway-state", persistentVolumeClaim: { claimName: name } },
  );
  assert.deepEqual(
    topology.gatewayPod.spec.containers[0].volumeMounts
      .filter(({ name }) => name === "openclaw-gateway-state")
      .map(({ subPath, mountPath }) => [subPath, mountPath]),
    [
      ...gatewayPrivatePaths,
      ...(topology.mode === "embedded"
        ? [["workspace", "/home/node/.openclaw/workspace"]]
        : [["sessions", "/home/node/.openclaw/agents/main/sessions"]]),
    ],
  );
  if (topology.harnessPod !== undefined) {
    assert.equal(
      JSON.stringify(topology.harnessPod.spec).includes(name),
      false,
      "the Codex Pod must never mount the gateway-private claim",
    );
  }
  return claim;
}

function gatewayRpc(topology) {
  return installedGatewayRpc(
    (script) => execNode(topology.gatewayPlacement, topology.gatewayPod.metadata.name, script),
    180_000,
  );
}

function gatewayCall(topology, method, params, timeoutMs) {
  return gatewayRpc(topology).call(method, params, timeoutMs);
}

async function assertDedicatedSkillSources(topology) {
  const configurationPath = `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`;
  const original = await topology.request("GET", configurationPath);
  assert.equal(original.status, 200);
  const enabled = structuredClone(original.data.values);
  (enabled.skills ??= {}).install ??= {};
  enabled.skills.install.allowUploadedArchives = true;
  async function deploy(values) {
    const updated = await topology.request("PATCH", configurationPath, { values });
    assert.equal(updated.status, 200, JSON.stringify(updated.error));
    const revision = await topology.request(
      "POST",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/deploy`,
    );
    assert.equal(revision.status, 202, JSON.stringify(revision.error));
    await waitFor(`Skill policy deployment ${revision.data.id}`, () =>
      topology.events.find(
        (event) =>
          event.event === "worker.completed" &&
          event.revisionId === revision.data.id &&
          event.outcome === "success",
      ),
    );
    topology.gatewayPod = await waitForReadyGatewayPod(topology, revision.data.id);
    topology.harnessPod = await waitForReadyAgentPod(topology, revision.data.id);
    topology.revision = revision.data;
  }
  async function readFileOrMissing(namespace, pod, path) {
    return JSON.parse(
      await execNode(
        namespace,
        pod,
        `try { process.stdout.write(JSON.stringify(require("node:fs").readFileSync(${JSON.stringify(path)}, "utf8"))); }
         catch (error) { if (error.code !== "ENOENT") throw error; process.stdout.write("null"); }`,
      ),
    );
  }
  const exercise = async () => {
    await deploy(enabled);
    return assertDedicatedSkillSourceLifecycle({
      callGateway: (method, params) => gatewayCall(topology, method, params),
      readHarnessFile: (path) =>
        readFileOrMissing(topology.placement, topology.harnessPod.metadata.name, path),
      readGatewayFile: (path) =>
        readFileOrMissing(topology.gatewayPlacement, topology.gatewayPod.metadata.name, path),
      withNodeWritesDenied: async (run) => {
        const snapshot = await gatewayCall(topology, "config.get", {});
        const effective = snapshot.config.plugins.entries["file-transfer"].config;
        const nodeId = effective.workspaces.main.nodeId;
        assert.equal(typeof nodeId, "string");
        const policy = effective.nodes[nodeId] ?? effective.nodes["*"];
        assert.ok(policy, "the workspace must have an effective node policy");
        const denied = structuredClone(enabled);
        const transfer = (denied.plugins.entries["file-transfer"] ??= {});
        transfer.enabled = true;
        (transfer.config ??= {}).nodes = {
          "*": { ...structuredClone(policy), allowWritePaths: [] },
        };
        await withSkillPolicyRestore(
          async () => {
            await deploy(denied);
            await run();
          },
          () => deploy(enabled),
          "Denied node-write test failed and enabled Skill policy restoration failed.",
        );
      },
    });
  };
  return withSkillPolicyRestore(
    exercise,
    () => deploy(original.data.values),
    "Skill source lifecycle failed and original Skill policy restoration failed.",
  );
}

async function assertGatewayEffectiveDefaultModel(context, topology, expectedModel) {
  // Read through the shipped CLI instead of a removed plugin SDK export.
  const model = JSON.parse(
    await kubectl(
      "exec",
      topology.gatewayPod.metadata.name,
      "--namespace",
      topology.gatewayPlacement,
      "--",
      "node",
      "/app/openclaw.mjs",
      "config",
      "get",
      "agents.defaults.model",
      "--json",
    ),
  );
  const actualModel = typeof model === "string" ? model : model?.primary;
  assert.ok(
    typeof actualModel === "string" && actualModel.trim(),
    "Effective runtime config did not expose agents.defaults.model",
  );
  assert.equal(
    actualModel,
    expectedModel,
    `gateway effective default model does not match its runtime projection: ${actualModel}`,
  );
  context.diagnostic(`${topology.mode}: effective default model ${actualModel}`);
}

function messageText(message) {
  if (typeof message.content === "string") {
    return message.content;
  }
  return (message.content ?? [])
    .filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("\n");
}

function assertNativeToolSucceeded(history, marker, expectedText) {
  const historyJson = JSON.stringify(history);
  assert.doesNotMatch(
    historyJson,
    /require_escalated/,
    "native Codex execution must not request escalated execution",
  );
  assert.equal(
    history.messages.some(({ role, stopReason }) => role === "assistant" && stopReason === "error"),
    false,
    "the native provider turn must not end in an assistant error",
  );

  const call = history.messages
    .flatMap((message) => {
      if (message.role !== "assistant" || !Array.isArray(message.content)) {
        return [];
      }
      return message.content
        .filter((block) => block?.type === "toolCall" && ["bash", "exec"].includes(block.name))
        .map((block) => ({ message, block }));
    })
    .find(({ block }) => JSON.stringify(block.arguments ?? {}).includes(marker));
  assert.ok(call, "chat.history must retain the native shell tool call for the probe");

  const result = history.messages.find(
    (message) =>
      message.role === "toolResult" &&
      (call.block.id === undefined || message.toolCallId === call.block.id) &&
      ["bash", "exec"].includes(message.toolName) &&
      messageText(message).includes(marker) &&
      messageText(message).includes(expectedText),
  );
  assert.ok(result, "chat.history must retain the successful native shell tool result");
  assert.notEqual(result.isError, true, "native shell tool result must not be marked as an error");
  if (result.details?.exitCode !== undefined) {
    assert.equal(result.details.exitCode, 0);
  }
  if (typeof result.details?.status === "string") {
    assert.match(result.details.status, /completed|success/i);
  }
}

function readAvailableGatewayHistory(topology, sessionKey, limit) {
  return gatewayRpc(topology).readAvailableHistory(sessionKey, limit);
}

async function waitForGatewayHistory(topology, sessionKey, description, select) {
  return waitFor(description, async () => {
    const history = await readAvailableGatewayHistory(topology, sessionKey);
    if (history === undefined) {
      return undefined;
    }
    assert.equal(
      history.messages.some(
        ({ role, stopReason }) => role === "assistant" && stopReason === "error",
      ),
      false,
      "the actual provider turn must succeed",
    );
    return select(history);
  });
}

async function assertConversation(topology, sessionKey, nonce) {
  return waitForGatewayHistory(topology, sessionKey, `provider transcript ${nonce}`, (history) => {
    const user = history.messages.find(
      (message) => message.role === "user" && messageText(message).includes(nonce),
    );
    return user && assistantMessageContaining(history, nonce) ? history : undefined;
  });
}

function assistantMessageContaining(history, nonce) {
  return history.messages.find(
    (message) => message.role === "assistant" && messageText(message).includes(nonce),
  );
}

function artifactSummaryForDiagnostics({
  id,
  type,
  title,
  mimeType,
  sizeBytes,
  sessionKey,
  messageSeq,
  source,
  download,
}) {
  return {
    id,
    type,
    title,
    ...(mimeType === undefined ? {} : { mimeType }),
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(messageSeq === undefined ? {} : { messageSeq }),
    ...(source === undefined ? {} : { source }),
    download: { mode: download?.mode },
  };
}

async function inspectGatewayPersistence(topology, imageDigest, sessionKey, sessionId) {
  // Read existing persisted state only. Missing/corrupt storage fails; the probe never creates it.
  const prefix = "OCE_GATEWAY_PERSISTENCE=";
  const output = await execNode(
    topology.gatewayPlacement,
    topology.gatewayPod.metadata.name,
    `
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("node:fs");
    const path = require("node:path");
    const { createHash } = require("node:crypto");

    function messageText(message) {
      if (typeof message.content === "string") return message.content;
      return (message.content ?? []).filter(block => block.type === "text").map(block => block.text).join("\\n");
    }

    function files(dir) { return fs.readdirSync(dir, {withFileTypes:true}).flatMap(entry => {
      const file=path.join(dir,entry.name); return entry.isDirectory() ? files(file) : entry.isFile() ? [file] : [];
    }); }

    (async () => {
      const canonicalSessionKey = ${JSON.stringify(sessionKey)}.trim().toLowerCase();
      if (${JSON.stringify(sessionKey)} !== canonicalSessionKey) {
        throw new Error("Test generated a noncanonical session key");
      }
      const expectedSessionId = ${JSON.stringify(sessionId)};
      if (typeof expectedSessionId !== "string" || !expectedSessionId.trim()) {
        throw new Error("Test must probe persistence with the exact session id exposed by chat.history");
      }

      const stateDatabase = "/home/node/.openclaw/state/openclaw.sqlite";
      const transcriptDatabase = "/home/node/.openclaw/agents/main/agent/openclaw-agent.sqlite";
      const databases = [stateDatabase, transcriptDatabase].map(file => {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          db.exec("PRAGMA busy_timeout=5000");
          return { file, integrity: db.prepare("PRAGMA integrity_check").all().map(row => Object.values(row)[0]) };
        } finally { db.close(); }
      });

      // Each exec is a fresh runtime. Prepare its config only after checking the existing stores.
      const { captureRuntimeConfigAsyncReader } = await import("openclaw/plugin-sdk/runtime-config-snapshot");
      await captureRuntimeConfigAsyncReader()();
      const {
        readVisibleSessionTranscriptMessageEntries,
        resolveSessionTranscriptTarget,
      } = await import("openclaw/plugin-sdk/session-transcript-runtime");
      const target = await resolveSessionTranscriptTarget({
        sessionId: expectedSessionId,
        sessionKey: canonicalSessionKey,
      });
      const entries = await readVisibleSessionTranscriptMessageEntries(target);
      const transcript = {
        agentId: target.agentId,
        memoryKey: target.memoryKey,
        sessionId: target.sessionId,
        sessionKey: target.sessionKey,
        targetKind: target.targetKind,
        messages: entries.map(({entryId, parentId, role, seq, message}) => ({
          entryId,
          parentId: parentId ?? null,
          role,
          seq,
          text: messageText(message),
        })),
      };

      const media = files("/home/node/.openclaw/media").filter(file =>
        createHash("sha256").update(fs.readFileSync(file)).digest("hex") === ${JSON.stringify(imageDigest)});
      process.stdout.write("\\n" + ${JSON.stringify(prefix)} + JSON.stringify({
        databases,
        media,
        transcript,
      }) + "\\n");
    })().catch(error => {
      console.error(error);
      process.exit(1);
    });
  `,
  );
  const records = output.split(/\r?\n/).filter((line) => line.startsWith(prefix));
  assert.equal(records.length, 1, "Expected one persistence probe result");
  return JSON.parse(records[0].slice(prefix.length));
}

async function assertRetainedArtifact(
  topology,
  sessionKey,
  {
    expectedId,
    expectedData = continuityImage,
    messageSeq,
    expectedType = "image",
    expectedMimeType = "image/png",
  } = {},
) {
  const deadline = Date.now() + 240_000;
  let lastArtifacts = [];
  let artifact;
  while (Date.now() < deadline && artifact === undefined) {
    const { artifacts } = await gatewayCall(topology, "artifacts.list", { sessionKey });
    lastArtifacts = artifacts.map(artifactSummaryForDiagnostics);
    artifact = artifacts.find(
      ({ type, id, source, messageSeq: artifactMessageSeq }) =>
        type === expectedType &&
        /^artifact_[A-Za-z0-9_-]+$/.test(id) &&
        source === "session-transcript" &&
        (expectedId === undefined || id === expectedId) &&
        (messageSeq === undefined || artifactMessageSeq === messageSeq),
    );
    if (artifact === undefined) {
      await delay(750);
    }
  }
  if (artifact === undefined) {
    const history = await gatewayCall(topology, "chat.history", { sessionKey, limit: 10 });
    const observed = history.messages.map((message) => ({
      role: message.role,
      text: messageText(message).slice(0, 800),
      seq: message.__openclaw?.seq,
      contentTypes: Array.isArray(message.content)
        ? message.content.map((block) => block.type)
        : [],
    }));
    assertNoSecretMaterial(
      observed,
      [topology.gatewayPassword, process.env.OPENAI_API_KEY],
      "artifact failure history",
    );
    process.stderr.write(`Artifact failure history: ${JSON.stringify(observed)}\n`);
  }
  assert.ok(
    artifact,
    `Timed out waiting for retained ${expectedType} artifact. Last artifacts: ${JSON.stringify(lastArtifacts)}`,
  );
  assert.equal(artifact.download.mode, "url");
  // Mint a fresh ticket after each restart. The capability stays inside the Pod, out of kubectl args/logs.
  const downloaded = JSON.parse(
    await execNode(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
      `
    const assert = require("node:assert/strict");
    const { execFileSync } = require("node:child_process");
    const result = JSON.parse(execFileSync(process.execPath, ["/app/openclaw.mjs", "gateway", "call",
      "artifacts.download", "--params", ${JSON.stringify(JSON.stringify({ sessionKey, artifactId: artifact.id }))},
      "--json", "--timeout", "180000"], { encoding: "utf8", timeout: 210000 }));
    const origin = "http://127.0.0.1:" + process.env.OPENCLAW_GATEWAY_PORT;
    const url = new URL(result.url, origin);
    assert.equal(url.origin, origin);
    assert.ok(url.pathname.startsWith("/api/chat/media/outgoing/"));
    assert.ok(url.searchParams.has("mediaTicket"));
    assert.ok(Date.parse(result.expiresAt) > Date.now());
    (async () => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      assert.equal(response.status, 200, "the current artifact ticket must download the retained bytes");
      assert.ok(response.headers.get("content-type").startsWith(${JSON.stringify(expectedMimeType)}));
      process.stdout.write(JSON.stringify({data: Buffer.from(await response.arrayBuffer()).toString("base64")}));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `,
    ),
  );
  assert.deepEqual(Buffer.from(downloaded.data, "base64"), Buffer.from(expectedData, "base64"));
  return artifact.id;
}

function hasReadyCondition(pod) {
  return pod.status.conditions?.some(({ type, status }) => type === "Ready" && status === "True");
}

async function assertInterruptedGatewayTurnResumes(context, topology) {
  assert.ok(topology.harnessPod, "restart continuation requires the dedicated Codex topology");
  const configurationPath = `/namespaces/${topology.namespaceId}/configurations/${topology.agent.configurationId}`;
  async function deployReplacement(beforeCompletion) {
    const previousGatewayUid = topology.gatewayPod.metadata.uid;
    const previousHarnessUid = topology.harnessPod.metadata.uid;
    const deployed = await topology.request(
      "POST",
      `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}/deploy`,
    );
    assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
    if (beforeCompletion) {
      // Native startup can finish while OCC still waits for its service profile.
      // Observe the actual replacement before restoring that profile's authority.
      topology.revision = deployed.data;
      topology.harnessPod = await waitForReadyAgentPod(
        topology,
        deployed.data.id,
        previousHarnessUid,
      );
      topology.gatewayPod = await waitForReadyGatewayPod(
        topology,
        deployed.data.id,
        previousGatewayUid,
      );
      await beforeCompletion();
    }
    try {
      await waitFor("replacement Agent deployment", () =>
        topology.events.find(
          (event) =>
            event.event === "worker.completed" &&
            event.revisionId === deployed.data.id &&
            event.outcome === "success",
        ),
      );
    } catch (error) {
      context.diagnostic(
        `Replacement deployment status: ${JSON.stringify(await deploymentStatus(topology, deployed.data.id))}`,
      );
      throw error;
    }
    topology.revision = deployed.data;
    topology.harnessPod = await waitForReadyAgentPod(
      topology,
      deployed.data.id,
      previousHarnessUid,
    );
    topology.gatewayPod = await waitForReadyGatewayPod(
      topology,
      deployed.data.id,
      previousGatewayUid,
    );
  }
  // Named roles let the real Gateway revalidate a session owner's current authority.
  const configuration = await topology.request("GET", configurationPath);
  assert.equal(configuration.status, 200);
  const recoveryValues = structuredClone(
    prepareNativeAdminConfiguration(configuration.data.values, {
      agent: topology.agent,
      installationId: topology.installation.id,
      publicOrigin: topology.controllerAuthBaseURL,
      domain: topology.nativeAdmin.domain,
    }),
  );
  recoveryValues.gateway.roles = {
    default: "administrator",
    definitions: {
      administrator: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
      reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
    },
  };
  const configured = await topology.request("PATCH", configurationPath, { values: recoveryValues });
  assert.equal(configured.status, 200, JSON.stringify(configured.error));
  await deployReplacement();
  const ingress = await createNativeIngressTransport({
    artifacts: topology.directory,
    nativeDomain: topology.nativeAdmin.domain,
    publicHost: new URL(topology.controllerAuthBaseURL).hostname,
  });
  ingress.setUpstream(topology.controllerUrl);
  context.after(async () => {
    for (const socket of ingress.sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => ingress.server.close(resolve));
  });
  await new Promise((resolve, reject) => {
    ingress.server.once("error", reject);
    ingress.server.listen(0, "127.0.0.1", resolve);
  });
  const ingressAddress = ingress.server.address();
  assert.ok(ingressAddress && typeof ingressAddress === "object");
  const completedKey = `agent:main:completed-${randomUUID()}`;
  const completedNonce = `COMPLETED-${randomUUID()}`;
  await gatewayCall(topology, "chat.send", {
    sessionKey: completedKey,
    idempotencyKey: randomUUID(),
    message: `Reply with exactly ${completedNonce}. Do not use tools.`,
  });
  const completed = await assertConversation(topology, completedKey, completedNonce);

  async function startInterruptedWork(label) {
    // A Gateway crash leaves the remote executor alive. Its finite command must
    // finish before native recovery can adopt the thread without taking it over.
    const sleepSeconds = label === "gateway-process" ? 90 : 600;
    let sessionKey = `agent:main:${label}-${randomUUID()}`;
    let ownerProfileId;
    let ownerRole;
    if (["owner", "revoked-owner"].includes(label)) {
      // OCC authenticates the person, then its native-admin proxy uses the shared
      // service profile. This proves native profile authority, not per-human identity.
      // Restricted HTTP chat cannot enforce model policy on a remote Codex.
      const access = await topology.request(
        "GET",
        `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}/native-admin`,
      );
      assert.equal(access.status, 200, JSON.stringify(access.error));
      assert.equal(access.data.status, "available");
      const transport = createConsoleFixtureTransport(
        topology.controllerAuthBaseURL,
        topology.controllerUrl,
      );
      const login = await signInWithEmailPassword({
        origin: topology.controllerAuthBaseURL,
        fetch: transport.fetchThroughLoopback,
        ...topology.credentials,
        headers: {
          host: new URL(topology.controllerAuthBaseURL).host,
          origin: topology.controllerAuthBaseURL,
        },
      });
      const { GatewayClient } = createRequire(
        new URL("../../apps/controller/package.json", import.meta.url),
      )("@openclaw/gateway-client");
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const rawPublicKey = publicKey.export({ format: "jwk" }).x;
      let client;
      let timeout;
      const connected = new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Native admin connection timed out")), 30_000);
        client = new GatewayClient({
          url: `wss://127.0.0.1:${ingressAddress.port}`,
          tlsServerName: access.data.host,
          tlsFingerprint: ingress.certificateFingerprint,
          origin: access.data.origin,
          edgeAuthHeaders: {
            ...authenticatedHeaders(login),
            host: new URL(access.data.origin).host,
          },
          clientName: "openclaw-control-ui",
          mode: "ui",
          role: "operator",
          scopes: ["operator.admin"],
          deviceIdentity: {
            deviceId: createHash("sha256")
              .update(Buffer.from(rawPublicKey, "base64url"))
              .digest("hex"),
            publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
            privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
          },
          hostDeps: {
            signDevicePayload: (pem, payload) =>
              sign(null, Buffer.from(payload), pem).toString("base64url"),
            publicKeyRawBase64UrlFromPem: (pem) => createPublicKey(pem).export({ format: "jwk" }).x,
          },
          onHelloOk: resolve,
          onConnectError: reject,
        });
      });
      try {
        client.start();
        await connected;
        const { profile } = await client.request("users.self", {});
        ownerProfileId = profile.id;
        ownerRole = profile.role;
        assert.notEqual(
          ownerProfileId,
          "gateway-owner",
          "the shared-secret owner is not revocable",
        );
        await client.request("sessions.create", { key: sessionKey, agentId: "main" });
        const ready = `OWNER-READY-${randomUUID()}`;
        await client.request("chat.send", {
          sessionKey,
          idempotencyKey: randomUUID(),
          message: `Reply with exactly ${ready}. Do not use tools.`,
        });
        await assertConversation(topology, sessionKey, ready);
        const sessions = await gatewayCall(topology, "sessions.list", { limit: 100 });
        const created = sessions.sessions.find((session) => session.key === sessionKey);
        assert.equal(created?.createdActor?.type, "human");
        assert.equal(created.createdActor.id, ownerProfileId);
      } finally {
        clearTimeout(timeout);
        client.stop();
        await client.stopAndWait({ timeoutMs: 1_000 });
      }
    }
    const nonce = `RECOVERED-${randomUUID()}`;
    const ledger = `/home/node/workspace/${nonce}.txt`;
    // The real model records an effect before blocking. Recovery must inspect that
    // retained effect instead of blindly replaying the original command.
    const prompt = [
      `Use your native shell tool to inspect ${ledger}.`,
      `If it does not exist, run: printf 'started\\n' >> ${ledger}; sleep ${sleepSeconds}`,
      "Wait for that command to finish before replying. Do not start background work.",
      "If execution is interrupted, inspect the file before continuing:",
      "if it already contains started, do not append again or repeat the sleep.",
      `After the command finishes or after recovering the existing file, reply with exactly ${nonce}.`,
    ].join("\n");
    const admitted = await gatewayCall(topology, "chat.send", {
      sessionKey,
      idempotencyKey: randomUUID(),
      message: prompt,
    });
    await waitFor(`the native Harness effect for ${label}`, async () => {
      const value = await execNode(
        topology.placement,
        topology.harnessPod.metadata.name,
        `const fs = require("node:fs"); process.stdout.write(fs.existsSync(${JSON.stringify(ledger)}) ? fs.readFileSync(${JSON.stringify(ledger)}, "utf8") : "");`,
      );
      return value === "started\n";
    });
    const history = await gatewayCall(topology, "chat.history", { sessionKey, limit: 100 });
    const { session } = await gatewayCall(topology, "sessions.describe", { key: sessionKey });
    assert.equal(session.hasActiveRun, true, "the original turn must still own active work");
    assert.ok(session.activeRunIds.includes(admitted.runId), "the submitted run must be active");
    assert.equal(
      history.messages.some(
        (message) => message.role === "assistant" && messageText(message).trim() === nonce,
      ),
      false,
      "the original turn must still be unfinished when interrupted",
    );
    return {
      sessionKey,
      nonce,
      ledger,
      prompt,
      sessionId: history.sessionId,
      ownerProfileId,
      ownerRole,
    };
  }

  // Explicit cancellation is intentional, so a subsequent restart must leave it stopped.
  const cancelled = await startInterruptedWork("cancelled");
  const stopped = await gatewayCall(topology, "chat.abort", {
    sessionKey: cancelled.sessionKey,
    userInitiated: true,
  });
  assert.equal(stopped.aborted, true, "the negative control must explicitly cancel active work");
  await waitFor("explicit cancellation to finish", async () => {
    const { session } = await gatewayCall(topology, "sessions.describe", {
      key: cancelled.sessionKey,
    });
    return session.hasActiveRun === false;
  });
  const cancelledHistory = await gatewayCall(topology, "chat.history", {
    sessionKey: cancelled.sessionKey,
    limit: 100,
  });
  const finished = [
    [completedKey, completed],
    [cancelled.sessionKey, cancelledHistory],
  ];
  async function assertRefusedWork(replacement, interrupted) {
    const probeKey = `agent:main:replacement-ready-${randomUUID()}`;
    const probeNonce = `READY-${randomUUID()}`;
    await gatewayCall(topology, "chat.send", {
      sessionKey: probeKey,
      idempotencyKey: randomUUID(),
      message: `Reply with exactly ${probeNonce}. Do not use tools.`,
    });
    // A completed fresh turn proves the new revision finished startup. It does
    // not send input to the interrupted session or manufacture its recovery.
    await assertConversation(topology, probeKey, probeNonce);
    const stoppedHistory = await gatewayCall(topology, "chat.history", {
      sessionKey: interrupted.sessionKey,
      limit: 100,
    });
    const { session } = await gatewayCall(topology, "sessions.describe", {
      key: interrupted.sessionKey,
    });
    assert.equal(session.hasActiveRun, false);
    assert.equal(stoppedHistory.sessionId, interrupted.sessionId);
    assert.equal(
      stoppedHistory.messages.some(
        (message) => message.__openclaw?.continuation?.source === "restart",
      ),
      false,
      `${replacement} must refuse continuation of the predecessor's interrupted turn`,
    );
    assert.equal(
      stoppedHistory.messages.some(
        (message) =>
          message.role === "assistant" && messageText(message).trim() === interrupted.nonce,
      ),
      false,
    );
    assert.equal(
      await readFileInPod(
        topology.placement,
        topology.harnessPod.metadata.name,
        interrupted.ledger,
      ),
      "started\n",
    );
    return stoppedHistory;
  }

  for (const replacement of [
    "owner",
    "revoked-owner",
    "configuration-change",
    "gateway-pod",
    "workload-pods",
    "gateway-process",
    "deployment",
    "explicit-stop",
  ]) {
    const interrupted = await startInterruptedWork(replacement);
    let queuedNonce;
    if (replacement === "explicit-stop") {
      queuedNonce = `QUEUED-${randomUUID()}`;
      await gatewayCall(topology, "chat.send", {
        sessionKey: interrupted.sessionKey,
        idempotencyKey: randomUUID(),
        queueMode: "followup",
        message: `Reply with exactly ${queuedNonce}. Do not use tools.`,
      });
      const queued = await gatewayCall(topology, "chat.history", {
        sessionKey: interrupted.sessionKey,
        limit: 100,
      });
      assert.equal(
        queued.pendingInputs.queuedCount,
        1,
        "the stop control must contain an accepted durable follow-up",
      );
    }
    const previousUid = topology.gatewayPod.metadata.uid;
    if (replacement === "gateway-process") {
      const container = topology.gatewayPod.status.containerStatuses.find(
        ({ name }) => name === "gateway",
      );
      assert.ok(container, "the native Gateway container must be identifiable");
      // Kill only the native lock holder. Its live wrapper must reap it before
      // releasing locks; this does not simulate loss of the whole PID namespace.
      await execNode(
        topology.gatewayPlacement,
        topology.gatewayPod.metadata.name,
        `
      const fs = require("node:fs");
      const assert = require("node:assert/strict");
      const { spawn } = require("node:child_process");
      const { pid } = JSON.parse(fs.readFileSync("/home/node/.openclaw/tmp/openclaw-1000/gateway.state.lock", "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      const child = spawn(process.execPath, ["-e", "setTimeout(() => process.kill(" + pid + ", 'SIGKILL'), 500)"], { detached: true, stdio: "ignore" });
      child.unref();
    `,
      );
      topology.gatewayPod = await waitFor("native Gateway crash recovery", async () => {
        const pod = await resource(
          "pod",
          topology.gatewayPod.metadata.name,
          topology.gatewayPlacement,
        );
        return pod.status.containerStatuses?.some(
          ({ name, restartCount }) => name === "gateway" && restartCount > container.restartCount,
        ) && hasReadyCondition(pod)
          ? pod
          : undefined;
      });
      assert.equal(topology.gatewayPod.metadata.uid, previousUid);
    } else if (
      ["owner", "deployment", "explicit-stop", "revoked-owner", "configuration-change"].includes(
        replacement,
      )
    ) {
      if (replacement === "revoked-owner") {
        await gatewayCall(topology, "users.setRole", {
          profileId: interrupted.ownerProfileId,
          role: "reader",
        });
      }
      if (replacement === "configuration-change") {
        // A harmless supported settings edit retains the Harness and its saved conversation.
        const changedValues = structuredClone(recoveryValues);
        (changedValues.skills ??= {}).install ??= {};
        changedValues.skills.install.allowUploadedArchives = true;
        const changed = await topology.request("PATCH", configurationPath, {
          values: changedValues,
        });
        assert.equal(changed.status, 200, JSON.stringify(changed.error));
      }
      if (replacement === "explicit-stop") {
        // Deny workload deletion only for this fixture's scoped worker. A committed
        // stop must save the desired state even when Kubernetes teardown cannot finish.
        const role = await resource("clusterrole", topology.controllerTenantRole);
        const blockedRules = role.rules.map((rule) => ({
          ...rule,
          verbs: rule.verbs.filter((verb) => verb !== "delete"),
        }));
        await kubectl(
          "patch",
          "clusterrole",
          topology.controllerTenantRole,
          "--type=json",
          "--patch",
          JSON.stringify([{ op: "replace", path: "/rules", value: blockedRules }]),
        );
        try {
          const stoppedAgent = await topology.request(
            "POST",
            `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}/stop`,
          );
          assert.equal(stoppedAgent.status, 202, JSON.stringify(stoppedAgent.error));
          await waitFor("the explicit stop to encounter denied teardown", async () => {
            const result = await topology.observerPool.query(
              `SELECT work.state, work.attempt_count, event.details->>'reasonCode' AS reason_code
               FROM occ.controller_work AS work
               JOIN occ.audit_events AS event
                 ON event.namespace_id = work.namespace_id AND event.actor_id = work.actor_id
                 AND event.resource_kind = 'agent' AND event.resource_id = work.agent_id
                 AND event.kind = 'mutation' AND event.action = 'reconcile'
                 AND event.details->>'workId' = work.idempotency_key
                 AND event.outcome = 'failure' AND event.occurred_at >= work.created_at
               WHERE work.agent_id = $1 AND work.agent_target = 'stopped'
               ORDER BY work.created_at DESC, event.occurred_at DESC LIMIT 1`,
              [topology.agent.id],
            );
            const work = result.rows[0];
            // Retry reasons belong to the durable attempt audit, not terminal work fields.
            return work?.attempt_count > 0 &&
              work.state === "queued" &&
              work.reason_code === "DEPENDENCY_UNAVAILABLE"
              ? work
              : undefined;
          });
          const state = await topology.observerPool.query(
            "SELECT desired_runtime_state FROM occ.agents WHERE id = $1",
            [topology.agent.id],
          );
          assert.equal(state.rows[0].desired_runtime_state, "stopped");
        } finally {
          await kubectl(
            "patch",
            "clusterrole",
            topology.controllerTenantRole,
            "--type=json",
            "--patch",
            JSON.stringify([{ op: "replace", path: "/rules", value: role.rules }]),
          );
        }
      }
      let revokedHistory;
      await deployReplacement(
        replacement === "revoked-owner"
          ? async () => {
              // Revoking the native-admin session's shared profile also blocks OCC's
              // readiness requests. Prove refusal while revoked, then restore the exact
              // prior assignment so the deployment and later controls can complete.
              try {
                const { profiles } = await gatewayCall(topology, "users.list", {});
                assert.equal(
                  profiles.find((profile) => profile.id === interrupted.ownerProfileId)?.role,
                  "reader",
                );
                revokedHistory = await assertRefusedWork(replacement, interrupted);
              } finally {
                await gatewayCall(topology, "users.setRole", {
                  profileId: interrupted.ownerProfileId,
                  role: interrupted.ownerRole ?? null,
                });
              }
            }
          : undefined,
      );
      if (replacement === "revoked-owner") {
        const stoppedHistory =
          revokedHistory ?? (await assertRefusedWork(replacement, interrupted));
        finished.push([interrupted.sessionKey, stoppedHistory]);
        context.diagnostic(`${replacement} left interrupted work stopped after redeployment`);
        console.info(`k3d dedicated: ${replacement} refusal passed.`);
        continue;
      }
    } else if (replacement === "workload-pods") {
      const previousHarnessUid = topology.harnessPod.metadata.uid;
      // Replace both Pods with the same Agent revision and retained volumes.
      await Promise.all([
        kubectl(
          "delete",
          "pod",
          topology.gatewayPod.metadata.name,
          "--namespace",
          topology.gatewayPlacement,
          "--wait=true",
          "--timeout=120s",
        ),
        kubectl(
          "delete",
          "pod",
          topology.harnessPod.metadata.name,
          "--namespace",
          topology.placement,
          "--wait=true",
          "--timeout=120s",
        ),
      ]);
      topology.harnessPod = await waitForReadyAgentPod(
        topology,
        topology.revision.id,
        previousHarnessUid,
      );
      topology.gatewayPod = await waitForReadyGatewayPod(
        topology,
        topology.revision.id,
        previousUid,
      );
    } else {
      await kubectl(
        "delete",
        "pod",
        topology.gatewayPod.metadata.name,
        "--namespace",
        topology.gatewayPlacement,
        "--wait=true",
        "--timeout=120s",
      );
      topology.gatewayPod = await waitForReadyGatewayPod(
        topology,
        topology.revision.id,
        previousUid,
      );
    }
    // There is deliberately no second chat.send: only native startup recovery can
    // admit the continuation whose final answer this observer waits for.
    const description = `automatic interrupted-turn completion after ${replacement}`;
    const countMessages = (history, role, text) =>
      history.messages.filter(
        (message) => message.role === role && messageText(message).trim() === text,
      ).length;
    let lastObservation = () => "history=unavailable";
    const recovered = await waitFor(
      () => `${description} (${lastObservation()})`,
      async () => {
        const history = await readAvailableGatewayHistory(topology, interrupted.sessionKey, 100);
        if (history === undefined) {
          lastObservation = () => "history=unavailable";
          return undefined;
        }
        const { session } = await gatewayCall(topology, "sessions.describe", {
          key: interrupted.sessionKey,
        });
        const hasAnswer = (nonce) => countMessages(history, "assistant", nonce) > 0;
        lastObservation = () => {
          const answered = hasAnswer(interrupted.nonce);
          const restarted = history.messages.some(
            (message) => message.__openclaw?.continuation?.source === "restart",
          );
          const queued = queuedNonce === undefined ? "none" : hasAnswer(queuedNonce);
          const active =
            typeof session.hasActiveRun === "boolean" ? session.hasActiveRun : "unknown";
          const sameSession = history.sessionId === interrupted.sessionId;
          return `active=${active} sameSession=${sameSession} restart=${restarted} answer=${answered} queuedAnswer=${queued}`;
        };
        return !session.hasActiveRun && hasAnswer(interrupted.nonce) ? history : undefined;
      },
    );
    async function assertRecoveredTurn(history) {
      assert.ok(
        history.sessionId === interrupted.sessionId,
        "recovery must retain session identity",
      );
      assert.equal(
        countMessages(history, "user", interrupted.prompt),
        1,
        "recovery must not resubmit the original user input",
      );
      assert.equal(
        history.messages.filter((message) => message.__openclaw?.continuation?.source === "restart")
          .length,
        1,
        "native startup must admit one restart continuation",
      );
      assert.equal(
        countMessages(history, "assistant", interrupted.nonce),
        1,
        "the interrupted task must deliver one final result",
      );
      const ledgerContents = await readFileInPod(
        topology.placement,
        topology.harnessPod.metadata.name,
        interrupted.ledger,
      );
      assert.ok(
        ledgerContents === "started\n",
        "continuation must inspect the retained effect without repeating it",
      );
    }
    await assertRecoveredTurn(recovered);
    if (queuedNonce !== undefined) {
      // Stop shuts down the workload; deployment admits eligible native continuation.
      // The follow-up was accepted before Stop and must not require another user send.
      await waitForGatewayHistory(
        topology,
        interrupted.sessionKey,
        "the queued reply to finish after explicit stop",
        async (history) => {
          if (countMessages(history, "assistant", queuedNonce) === 0) {
            return undefined;
          }
          const { session } = await gatewayCall(topology, "sessions.describe", {
            key: interrupted.sessionKey,
          });
          return session.hasActiveRun === false ? history : undefined;
        },
      );
      const finalHistory = await gatewayCall(topology, "chat.history", {
        sessionKey: interrupted.sessionKey,
        limit: 100,
      });
      // A replay during follow-up processing can invalidate the earlier recovery check.
      await assertRecoveredTurn(finalHistory);
      assert.equal(
        finalHistory.messages.filter(
          (message) => message.role === "user" && messageText(message).includes(queuedNonce),
        ).length,
        1,
        "the recovered session must contain one queued user input",
      );
      assert.equal(
        countMessages(finalHistory, "assistant", queuedNonce),
        1,
        "the queued turn must deliver one exact result",
      );
      finished.push([interrupted.sessionKey, finalHistory]);
    } else {
      finished.push([interrupted.sessionKey, recovered]);
    }
    context.diagnostic(`automatic interrupted-turn recovery passed: ${replacement}`);
    console.info(`k3d dedicated: ${replacement} recovery passed.`);
  }
  function transcriptSnapshot(messages) {
    const snapshot = structuredClone(messages);
    // chat.history projects the current profile avatar at read time. Role changes
    // refresh its cache version; retain actor identity and all transcript evidence.
    for (const message of snapshot) {
      const metadata = message.__openclaw;
      if (typeof metadata?.senderProfileAvatarUrl === "string") {
        metadata.senderProfileAvatarUrl = metadata.senderProfileAvatarUrl.replace(/\?v=\d+$/u, "");
      }
    }
    return snapshot;
  }
  for (const [sessionKey, before] of finished) {
    const after = await gatewayCall(topology, "chat.history", { sessionKey, limit: 100 });
    assert.equal(after.sessionId, before.sessionId);
    assert.deepEqual(
      transcriptSnapshot(after.messages),
      transcriptSnapshot(before.messages),
      `restart must leave finished work unchanged: ${sessionKey}`,
    );
  }
  context.diagnostic("dedicated interrupted turn completed automatically in its retained session");
  // Later HTTP checks use a local tunnel, which kubectl pins to the old Pod.
  topology.gatewayUrl = await topology.refreshGatewayUrl();
}

async function assertGatewayPodContinuity(context, topology, privateClaim) {
  const sessionKey = `agent:main:durability-${randomUUID()}`;
  const nonce = `OCE-BEFORE-${randomUUID()}`;
  await gatewayCall(topology, "chat.send", {
    sessionKey,
    idempotencyKey: randomUUID(),
    message: `Reply with exactly ${nonce}. Do not use tools; the attached PNG tests image retention.`,
    attachments: [
      {
        type: "image",
        mimeType: "image/png",
        fileName: "durability.png",
        content: continuityImage,
      },
    ],
  });
  const history = await assertConversation(topology, sessionKey, nonce);
  const digest = createHash("sha256").update(Buffer.from(continuityImage, "base64")).digest("hex");
  const uploaded = await inspectGatewayPersistence(topology, digest, sessionKey, history.sessionId);
  const inboundPath = uploaded.media.find((file) => file.includes("/media/inbound/"));
  assert.ok(inboundPath, "chat.send must persist the actual PNG under private media");
  // A real model returns the uploaded PNG through the supported MEDIA directive. No image-generation bill
  // or hand-written output file is needed to exercise managed outgoing records and their ticketed download.
  const imageNonce = `OCE-IMAGE-${randomUUID()}`;
  await gatewayCall(topology, "chat.send", {
    sessionKey,
    idempotencyKey: randomUUID(),
    message: `Return these exact two lines without tools or code fences:\n${imageNonce}\nMEDIA:${inboundPath}`,
  });
  const imageHistory = await assertConversation(topology, sessionKey, imageNonce);
  const imageMessageSeq = assistantMessageContaining(imageHistory, imageNonce)?.__openclaw?.seq;
  assert.equal(
    typeof imageMessageSeq,
    "number",
    "chat.history must expose the assistant transcript seq for the returned image artifact",
  );
  const artifactId = await assertRetainedArtifact(topology, sessionKey, {
    expectedData: continuityImage,
    messageSeq: imageMessageSeq,
  });
  const before = await inspectGatewayPersistence(topology, digest, sessionKey, history.sessionId);
  for (const database of before.databases) {
    assert.deepEqual(database.integrity, ["ok"]);
  }
  assert.equal(before.transcript.sessionKey, sessionKey);
  assert.equal(before.transcript.sessionId, history.sessionId);
  for (const role of ["user", "assistant"]) {
    assert.ok(
      before.transcript.messages.some(
        (message) => message.role === role && message.text.includes(nonce),
      ),
      `the initial ${role} turn must be exposed through the retained session transcript`,
    );
  }
  if (topology.harnessPod !== undefined) {
    const hidden = await execNode(
      topology.placement,
      topology.harnessPod.metadata.name,
      `
      const fs = require("node:fs");
      process.stdout.write(JSON.stringify(${JSON.stringify([...before.databases.map(({ file }) => file), ...before.media])}.filter(file => fs.existsSync(file))));
    `,
    );
    assert.deepEqual(
      JSON.parse(hidden),
      [],
      "Codex must not see the gateway private state, transcript database, or retained image files",
    );
  }

  // A dedicated Gateway runs OpenClaw tools in its own Pod, whose workspace is empty; the
  // thread must offer no tool that would list, edit or run commands there instead of the Harness.
  // Earlier cases started other threads; this session's thread is the one holding its nonce.
  const rolloutsBefore =
    topology.harnessPod === undefined ? undefined : await codexRollouts(topology, nonce);
  if (rolloutsBefore !== undefined) {
    assert.equal(rolloutsBefore.length, 1, "the session must own exactly one Codex rollout");
    assert.deepEqual(
      rolloutsBefore[0].dynamicTools.filter((name) => gatewayLocalCodexTools.includes(name)),
      [],
      "Codex must not receive OpenClaw tools that act on the Gateway Pod",
    );
    // Stop/start replaces both Pods. The rollout lives on the Harness claim, so the Gateway's
    // bound thread resumes instead of silently starting a new one.
    const previousHarnessUid = topology.harnessPod.metadata.uid;
    await kubectl(
      "delete",
      "pod",
      topology.harnessPod.metadata.name,
      "--namespace",
      topology.placement,
      "--wait=true",
      "--timeout=120s",
    );
    topology.harnessPod = await waitForReadyAgentPod(
      topology,
      topology.revision.id,
      previousHarnessUid,
    );
  }

  // Deleting the Pod destroys emptyDir state; only the owning durable claim can preserve these outcomes.
  const previousUid = topology.gatewayPod.metadata.uid;
  await kubectl(
    "delete",
    "pod",
    topology.gatewayPod.metadata.name,
    "--namespace",
    topology.gatewayPlacement,
    "--wait=true",
    "--timeout=120s",
  );
  topology.gatewayPod = await waitForReadyGatewayPod(topology, topology.revision.id, previousUid);
  const retained = await assertGatewayPrivateResources(topology);
  assert.equal(retained.metadata.uid, privateClaim.metadata.uid);
  await assertConversation(topology, sessionKey, nonce);
  await assertRetainedArtifact(topology, sessionKey, { expectedId: artifactId });
  const restored = await inspectGatewayPersistence(
    topology,
    digest,
    sessionKey,
    before.transcript.sessionId,
  );
  for (const database of restored.databases) {
    assert.deepEqual(database.integrity, ["ok"]);
  }
  assert.deepEqual(
    restored.transcript,
    before.transcript,
    "the exact visible session transcript messages must survive Pod replacement",
  );
  for (const file of before.media) {
    assert.ok(restored.media.includes(file), "all retained PNG files must survive");
  }
  const afterNonce = `OCE-AFTER-${randomUUID()}`;
  await gatewayCall(topology, "chat.send", {
    sessionKey,
    idempotencyKey: randomUUID(),
    message: `Reply with exactly ${afterNonce}. Do not use tools.`,
  });
  await assertConversation(topology, sessionKey, afterNonce);
  const continued = await inspectGatewayPersistence(
    topology,
    digest,
    sessionKey,
    before.transcript.sessionId,
  );
  assert.equal(continued.transcript.sessionId, before.transcript.sessionId);
  assert.equal(continued.transcript.sessionKey, before.transcript.sessionKey);
  for (const role of ["user", "assistant"]) {
    assert.ok(
      continued.transcript.messages.some(
        (message) => message.role === role && message.text.includes(afterNonce),
      ),
      `the post-restart ${role} turn must write to the retained session transcript`,
    );
  }
  if (rolloutsBefore !== undefined) {
    const rolloutsAfter = await codexRollouts(topology, afterNonce);
    assert.deepEqual(
      rolloutsAfter.map(({ file, threadId }) => ({ file, threadId })),
      rolloutsBefore.map(({ file, threadId }) => ({ file, threadId })),
      "the post-restart turn must resume the retained Codex thread, not start a new one",
    );
    assert.ok(
      rolloutsAfter[0].text.includes(afterNonce),
      "the resumed Codex thread must record the post-restart turn",
    );
    if (process.env.OCC_TEST_CODEX_OPENAI_BASE_URL !== undefined) {
      // Resume and subsequent turn construction re-resolve the selection; the
      // original provider/model tuple must survive both boundaries.
      for (const rollout of rolloutsAfter) {
        assertCustomCodexModelSelection(rollout);
      }
    }
  }
  context.diagnostic(
    `Gateway transcript, PNG ${artifactId}, and SQLite integrity survived Pod UID ${previousUid} -> ${topology.gatewayPod.metadata.uid}.`,
  );
}

// Matches the Gateway entrypoint's exclusions for a workspace-node Gateway.
const gatewayLocalCodexTools = Object.freeze([
  "ls",
  "read",
  "write",
  "edit",
  "apply_patch",
  "exec",
  "process",
  "gateway_exec",
  "gateway_process",
  "terminal",
  "portal",
  "openclaw",
  "plugins",
  "gateway",
]);

/** @param {unknown} rollout */
function assertCustomCodexModelSelection(rollout) {
  const fields = asRecord(rollout);
  assert.equal(fields?.modelProvider, "openai-compatible");
  const turnModels = fields?.turnModels;
  assert.ok(
    Array.isArray(turnModels) && turnModels.length > 0,
    "the native thread must record its selected turn model",
  );
  /** @type {readonly unknown[]} */
  const models = turnModels;
  assert.ok(
    models.every((model) => model === providerModel),
    "native Codex turns must preserve the complete selected model ID without a provider prefix",
  );
}

// Select inside the Pod so unrelated retained threads cannot exhaust kubectl output.
async function codexRollouts(topology, nonce) {
  const output = await execNode(
    topology.placement,
    topology.harnessPod.metadata.name,
    `
    const fs = require("node:fs");
    const path = require("node:path");
    const files = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.endsWith(".jsonl")) files.push(file);
      }
    };
    walk("/home/node/.codex/sessions");
    process.stdout.write(JSON.stringify(files.sort().flatMap((file) => {
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes(${JSON.stringify(nonce)})) return [];
      const records = text.split("\\n").filter(Boolean).map((line) => JSON.parse(line));
      const meta = records[0].payload;
      const names = (meta.dynamic_tools ?? []).flatMap((tool) =>
        tool.type === "namespace" ? tool.tools.map(({ name }) => name) : [tool.name],
      );
      const turnModels = records.filter((record) => record.type === "turn_context")
        .map((record) => record.payload.model);
      return { file, threadId: meta.id, modelProvider: meta.model_provider, turnModels, dynamicTools: names, text };
    })));
  `,
  );
  return JSON.parse(output);
}

async function assertEmbeddedCreatesNoHarnessWorkspaceClaim(topology) {
  const claimName = harnessWorkspaceClaimName(topology.agent.id);
  const claims = await resources("persistentvolumeclaims", topology.placement);
  assert.equal(
    claims.some(({ metadata }) => metadata.name === claimName),
    false,
    "embedded execution must not create an Agent Harness workspace PVC",
  );
  assert.equal(sharedVolumeClaimName(topology.gatewayPod), undefined);
  assert.deepEqual(sharedVolumeSubPaths(topology.gatewayPod), []);
}

async function execNode(namespace, pod, script) {
  return kubectl("exec", pod, "--namespace", namespace, "--", "node", "-e", script);
}

async function writeFileInPod(namespace, pod, file, content) {
  const script = `
    const { mkdirSync, writeFileSync } = require("node:fs");
    const { dirname } = require("node:path");
    const file = ${JSON.stringify(file)};
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ${JSON.stringify(content)});
  `;
  await execNode(namespace, pod, script);
}

async function readFileInPod(namespace, pod, file) {
  return execNode(
    namespace,
    pod,
    `const { readFileSync } = require("node:fs");process.stdout.write(readFileSync(${JSON.stringify(file)}, "utf8"));`,
  );
}

async function inspectFileInPod(namespace, pod, file) {
  return JSON.parse(
    await execNode(
      namespace,
      pod,
      `
        const { existsSync, readFileSync } = require("node:fs");
        const file = ${JSON.stringify(file)};
        if (!existsSync(file)) {
          process.stdout.write(JSON.stringify({ exists: false }));
          process.exit(0);
        }
        const content = readFileSync(file, "utf8");
        process.stdout.write(JSON.stringify({
          exists: true,
          sizeBytes: Buffer.byteLength(content),
          tail: content.slice(-1000),
        }));
      `,
    ),
  );
}

async function promiseResult(read) {
  try {
    return await read();
  } catch (error) {
    return { error: error?.message ?? String(error) };
  }
}

async function inspectDedicatedAgentsInstructionsDiagnostics(
  topology,
  sessionKey,
  instructionsPath,
) {
  const [gatewayInstructions, harnessInstructions, history] = await Promise.all([
    promiseResult(() =>
      inspectFileInPod(
        topology.gatewayPlacement,
        topology.gatewayPod.metadata.name,
        instructionsPath,
      ),
    ),
    promiseResult(() =>
      inspectFileInPod(topology.placement, topology.harnessPod.metadata.name, instructionsPath),
    ),
    promiseResult(() => gatewayCall(topology, "chat.history", { sessionKey, limit: 10 })),
  ]);
  return {
    gatewayInstructions,
    harnessInstructions,
    history: Array.isArray(history.messages)
      ? history.messages.map((message) => ({
          role: message.role,
          stopReason: message.stopReason,
          text: messageText(message).slice(0, 800),
          seq: message.__openclaw?.seq,
        }))
      : history,
  };
}

async function requestDedicatedAgentTurn(topology, sessionKey, prompt) {
  const response = await fetch(`${topology.gatewayUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${topology.gatewayPassword}`,
      "content-type": "application/json",
      "x-openclaw-session-key": sessionKey,
    },
    body: JSON.stringify({
      model: "openclaw/default",
      stream: false,
      messages: [{ role: "user", content: prompt }],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = await response.text();
  assertNoSecretMaterial(
    body,
    [topology.gatewayPassword, process.env.OPENAI_API_KEY],
    "Dedicated Agent responses must not expose credentials",
  );
  assert.equal(response.status, 200, `dedicated Agent model turn failed: ${body}`);
  return JSON.parse(body).choices?.[0]?.message?.content ?? "";
}

async function assertActualPublicGithubRead(topology) {
  const status = await gatewayCall(topology, "skills.status", { agentId: "main" });
  assert.ok(
    status.skills.some(({ name }) => name === "public-github-read"),
    "native managed skill discovery did not report the revision's public reader",
  );
  // The fresh, unbound Agent must discover the actual endpoint and obtain a
  // title absent from its prompt using the limited native proxy and Helm Service.
  const answer = await requestDedicatedAgentTurn(
    topology,
    "agent:main:read-public-pull",
    "Use your credential-free public GitHub reader to read pull request 27 in known public repository example/public-project. " +
      "Request the single pull's detail, not a list. Return its exact title. Use no credentials or escalated execution.",
  );
  assert.ok(
    answer.includes(topology.publicGithubRead.marker),
    "the Agent did not return the provider's pull title",
  );
}

const nativeChildCommand = 'node -p "crypto.randomUUID()"';

async function assertDedicatedNativeChildRelay(topology) {
  const marker = `OCE-NATIVE-CHILD-${randomUUID()}`;
  const sessionKey = `agent:main:native-child-${randomUUID()}`;
  const childTask =
    `Correlation: ${marker}. Run this command once with your native shell:\n` +
    `${nativeChildCommand}\n` +
    "Return only the UUID printed by the command as plain text.";
  const prompt =
    `Call native Codex spawn_agent exactly once with message=${JSON.stringify(childTask)}. ` +
    "Wait for that child to finish, then return only its final answer verbatim. " +
    "Do not answer for the child or use OpenClaw sessions_spawn.";
  const reply = await requestDedicatedAgentTurn(topology, sessionKey, prompt);
  // Gateway history can lag the HTTP response. Locate the native thread and its
  // persisted answer only among assistant messages after this submission.
  function waitForParentReplies(description, select) {
    return waitForGatewayHistory(topology, sessionKey, description, ({ messages }) => {
      const users = messages.filter(
        (message) => message.role === "user" && messageText(message).includes(prompt),
      );
      assert.ok(users.length <= 1, "the fresh Gateway session must contain the prompt only once");
      if (!users.length) {
        return undefined;
      }
      const parentId = (message) =>
        message.idempotencyKey?.match(/^codex-app-server:([^:]+):/)?.[1];
      const replies = messages
        .slice(messages.indexOf(users[0]) + 1)
        .filter((message) => message.role === "assistant" && parentId(message));
      const parentIds = new Set(replies.map(parentId));
      assert.ok(parentIds.size <= 1, "the Gateway transcript must identify one native parent");
      const [threadId] = parentIds;
      return threadId ? select(threadId, replies) : undefined;
    });
  }

  const parentThreadId = await waitForParentReplies("the native Gateway parent", (id) => id);
  const evidence = await readDedicatedNativeChildEvidence(
    topology.gatewayPlacement,
    topology.gatewayPod.metadata.name,
    parentThreadId,
    marker,
    prompt,
  );
  assert.equal(
    evidence.parentThreadId === parentThreadId,
    true,
    "receipt must identify the selected parent",
  );
  assert.equal(
    evidence.childThreadId !== parentThreadId,
    true,
    "receipt must identify a distinct child",
  );
  process.stderr.write(`k3d native child observation: ${JSON.stringify(evidence.observation)}\n`);
  const matchesChild = (text) =>
    typeof text === "string" &&
    createHash("sha256").update(text.trim()).digest("hex") === evidence.answerDigest;
  assert.ok(
    matchesChild(reply),
    "the current Gateway reply must equal the linked child's final answer",
  );
  await waitForParentReplies(
    "the persisted child answer on the selected Gateway parent",
    (id, replies) =>
      id === parentThreadId && replies.some((message) => matchesChild(messageText(message))),
  );
}

const nativeChildEvidenceStages = [
  "connect",
  "initialize",
  "parent-read",
  "child-read",
  "child-completion",
  "complete",
];

export async function readDedicatedNativeChildEvidence(
  namespace,
  pod,
  parentThreadId,
  marker,
  prompt,
  run = execNode,
) {
  // Derive the stdout receipt in both processes so its value stays out of the exec command.
  const receipt = createHash("sha256").update(marker).digest("hex");
  const output = await run(
    namespace,
    pod,
    `
      const assert = require("node:assert/strict");
      const { createHash } = require("node:crypto");
      const WebSocket = require("ws");
      const socket = new WebSocket(process.env.APP_SERVER_URL, {
        headers: { Authorization: "Bearer " + process.env.APP_SERVER_TOKEN },
        perMessageDeflate: false,
        handshakeTimeout: 10_000,
      });
      const pending = new Map();
      let nextId = 0;
      const observation = { stage: "connect", polls: 0, childCount: 0 };
      const fail = () => {
        for (const request of pending.values()) request.reject(new Error("Native child evidence connection closed"));
        pending.clear();
      };
      socket.on("error", fail);
      socket.on("close", fail);
      socket.on("message", (data) => {
        for (const line of data.toString().split("\\n").filter(Boolean)) {
          const message = JSON.parse(line);
          const request = pending.get(message.id);
          if (!request) continue;
          pending.delete(message.id);
          if (message.error) request.reject(new Error("Native thread/read failed: " + message.error.code));
          else request.resolve(message.result);
        }
      });
      const request = (method, params) => new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) return reject(new Error("Native child evidence connection is not open"));
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
      const expiresAt = Date.now() + 20_000;
      const deadline = setTimeout(() => socket.terminate(), 20_000);
      const marker = ${JSON.stringify(marker)};
      const prompt = ${JSON.stringify(prompt)};
      const userTexts = (turn) => turn.items.filter((item) => item.type === "userMessage")
        .flatMap((item) => item.content.filter((block) => block.type === "text").map((block) => block.text));
      // App Server projects argv with POSIX shell quoting. Accept only these complete
      // argv presentations for the ordinary Linux shell wrapper.
      const command = ${JSON.stringify(nativeChildCommand)};
      const commandForms = new Set(["/bin/bash", "/bin/sh"].flatMap((shell) =>
        ["-c", "-lc"].map((flag) => shell + " " + flag + " '" + command + "'")));
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      (async () => {
        try {
          await new Promise((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", () => reject(new Error("Native child evidence connection failed")));
          });
          observation.stage = "initialize";
          await request("initialize", {
            clientInfo: { name: "oce-native-child-proof", version: "1.0.0" },
            capabilities: { experimentalApi: true },
          });
          socket.send(JSON.stringify({ method: "initialized", params: {} }));
          let childId;
          let evidence;
          // A spawn record can be visible before the child's turn is terminal.
          // Observe that same child; never submit another turn or supply its answer.
          while (Date.now() < expiresAt) {
            observation.polls += 1;
            observation.stage = "parent-read";
            const parent = (await request("thread/read", {
              threadId: ${JSON.stringify(parentThreadId)}, includeTurns: true,
            })).thread;
            assert.equal(parent.id, ${JSON.stringify(parentThreadId)}, "read must return the selected native parent");
            const parentTurns = parent.turns.filter((turn) => userTexts(turn).some((text) => text.includes(prompt)));
            observation.parentTurnCount = parentTurns.length;
            assert.ok(parentTurns.length <= 1, "expected one native turn for this Gateway prompt");
            const parentTurn = parentTurns[0];
            observation.parentTurnCompleted = parentTurn?.status === "completed" && parentTurn.error == null;
            assert.ok(parentTurn?.status !== "failed" && parentTurn?.status !== "interrupted",
              "the linked native parent turn must succeed");
            const parentItems = parentTurn?.items ?? [];
            const starts = parentItems.filter((item) => item.type === "subAgentActivity" && item.kind === "started");
            const spawns = parentItems.filter((item) => item.type === "collabAgentToolCall" && item.tool === "spawnAgent");
            observation.startCount = starts.length;
            observation.spawnCount = spawns.length;
            assert.ok(starts.length <= 1 && spawns.length <= 1, "expected one native spawn per history projection");
            const spawn = spawns[0];
            const spawnCompleted = spawn?.status === "completed";
            assert.ok(!spawn || spawnCompleted || spawn.status === "inProgress", "the native spawn must succeed");
            const receivers = spawnCompleted ? spawn.receiverThreadIds : [];
            if (spawnCompleted) {
              assert.ok(Array.isArray(receivers) && receivers.length === 1, "the native spawn must identify one receiver");
            }
            const children = new Set([...starts.map((item) => item.agentThreadId), ...receivers]);
            observation.childCount = children.size;
            assert.ok(children.size <= 1, "expected one actual native child");
            if (children.size === 1) {
              const [candidate] = children;
              assert.ok(typeof candidate === "string" && candidate !== "" && candidate !== parent.id);
              if (childId !== undefined) assert.equal(candidate, childId, "native child identity must stay fixed");
              childId = candidate;
            }
            if (observation.parentTurnCompleted && (!spawn || spawnCompleted) && children.size === 1) {
              observation.stage = "child-read";
              const child = (await request("thread/read", { threadId: childId, includeTurns: true })).thread;
              assert.equal(child.id, childId, "read must return the selected native child");
              observation.parentMatches = child.parentThreadId === parent.id;
              assert.ok(observation.parentMatches, "child must belong to this Gateway turn");
              // Native child history can omit its initial userMessage. The exact
              // parent turn's spawn and parentThreadId establish task ownership;
              // require one child turn so an answer from later work cannot pass.
              observation.stage = "child-completion";
              observation.childTurnCount = child.turns.length;
              assert.ok(child.turns.length <= 1, "expected one turn for the fresh native child");
              const turn = child.turns[0];
              observation.childTaskCompleted = turn?.status === "completed" && turn.error == null;
              assert.ok(turn?.status !== "failed" && turn?.status !== "interrupted",
                "the linked native child turn must succeed");
              if (observation.childTaskCompleted) {
                const messages = turn.items.filter((item) => item.type === "agentMessage");
                const finals = messages.filter((item) => item.phase === "final_answer");
                observation.explicitFinalCount = finals.length;
                // An explicitly phased turn must identify its final. Older turns only have text.
                let finalMessage = finals.length === 1 ? finals[0] : undefined;
                if (messages.every((item) => item.phase == null)) {
                  finalMessage = messages.findLast((item) => typeof item.text === "string" && item.text.trim() !== "");
                }
                const final = finalMessage?.text?.trim();
                observation.finalUuid = typeof final === "string" && uuid.test(final) && !prompt.includes(final);
                const commands = turn.items.filter((item) => item.type === "commandExecution" &&
                  commandForms.has(item.command));
                observation.commandCount = commands.length;
                const commandItem = commands[0];
                observation.commandOutputPresent = typeof commandItem?.aggregatedOutput === "string";
                observation.commandMatched = observation.finalUuid && commands.length === 1 &&
                  turn.items.indexOf(commandItem) < turn.items.indexOf(finalMessage) &&
                  (commandItem.source == null || commandItem.source === "agent" || commandItem.source === "unifiedExecStartup") &&
                  commandItem.status === "completed" && commandItem.exitCode === 0 &&
                  commandItem.aggregatedOutput?.trim() === final;
                if (observation.commandMatched) {
                  observation.stage = "complete";
                  evidence = {
                    parentThreadId: parent.id,
                    childThreadId: child.id,
                    answerDigest: createHash("sha256").update(final).digest("hex"),
                    observation,
                  };
                  break;
                }
              }
              observation.stage = "child-completion";
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          assert.equal(observation.childCount, 1, "expected one actual native child");
          assert.ok(evidence, "the child itself must complete with the expected answer within the evidence deadline");
          process.stdout.write(JSON.stringify(evidence));
        } finally {
          clearTimeout(deadline);
          socket.terminate();
        }
      })().catch((error) => {
        const failure = error.code === "ERR_ASSERTION" ? "assertion" : "transport-or-protocol";
        console.error("Native child evidence " + failure + "; observation: " + JSON.stringify(observation));
        const receipt = createHash("sha256").update(marker).digest("hex");
        process.stdout.write(JSON.stringify({ receipt, stage: observation.stage }));
        process.exitCode = 1;
      });
    `,
  ).catch((error) => {
    // A rejected execFile retains stdout. Match only its complete, invocation-bound receipt.
    if (error?.code === 1) {
      const stage = nativeChildEvidenceStages.find(
        (stage) => error.stdout === JSON.stringify({ receipt, stage }),
      );
      if (stage !== undefined) {
        try {
          error.openclawCiDiagnostic = { kind: "topology-native-child", stage };
        } catch {
          // Some executors may reject with a read-only error. Keep the exec failure.
        }
      }
    }
    throw error;
  });
  return JSON.parse(output);
}

async function requestFreshDedicatedHarnessTurn(topology) {
  return execNode(
    topology.gatewayPlacement,
    topology.gatewayPod.metadata.name,
    `
      const socket = new WebSocket(process.env.APP_SERVER_URL, {
        headers: { Authorization: "Bearer " + process.env.APP_SERVER_TOKEN },
      });
      const pending = new Map();
      let requestId = 0;
      let assistant = "";
      let finished = false;
      const timeout = setTimeout(() => fail(new Error("Codex harness turn timed out")), 180_000);

      function fail(error) {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        socket.close();
        process.stderr.write(error.message || String(error));
        process.exitCode = 1;
      }

      function request(method, params) {
        const id = ++requestId;
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      }

      socket.addEventListener("open", async () => {
        try {
          await request("initialize", {
            clientInfo: { name: "openclaw-enterprise-integration", version: "1.0.0" },
          });
          socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
          const started = await request("thread/start", {
            cwd: "/home/node/workspace",
            model: ${JSON.stringify(providerModel)},
            approvalPolicy: "on-request",
            sandbox: "read-only",
            config: { project_doc_max_bytes: 131072 },
          });
          if (!started.instructionSources?.includes("/home/node/workspace/AGENTS.md")) {
            throw new Error("Fresh Codex harness thread did not load workspace AGENTS.md");
          }
          await request("turn/start", {
            threadId: started.thread.id,
            input: [{ type: "text", text: "What is 2 + 2? Answer briefly." }],
            sandboxPolicy: { type: "readOnly", networkAccess: false },
          });
        } catch (error) {
          fail(error);
        }
      });

      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.id !== undefined) {
          const request = pending.get(message.id);
          pending.delete(message.id);
          if (request) {
            if (message.error) request.reject(new Error(message.error.message));
            else request.resolve(message.result);
          }
        } else if (message.method === "item/completed") {
          if (message.params?.item?.type === "agentMessage") {
            assistant = message.params.item.text;
          }
        } else if (message.method === "turn/completed") {
          if (message.params?.turn?.status !== "completed") {
            fail(new Error("Codex harness turn did not complete successfully"));
            return;
          }
          finished = true;
          clearTimeout(timeout);
          process.stdout.write(assistant);
          socket.close();
        } else if (message.method === "error") {
          fail(new Error(message.params?.error?.message || "Codex harness turn failed"));
        }
      });
      socket.addEventListener("error", () => fail(new Error("Codex harness connection failed")));
      socket.addEventListener("close", () => {
        if (!finished) fail(new Error("Codex harness connection closed before the turn completed"));
      });
    `,
  );
}

async function assertDedicatedAgentsInstructionsInFreshSession(topology) {
  const instructionsPath = "/home/node/workspace/AGENTS.md";
  const suffix = "enterprise openclaw";
  const sessionKey = `enterprise-agents-${randomUUID()}`;

  // The Agent edits Harness storage; Gateway must read it through the paired node.
  const editResponse = await requestDedicatedAgentTurn(
    topology,
    sessionKey,
    `Use your file-editing tools to update ${instructionsPath}. Preserve its existing contents and append this exact instruction on a new line: End every response with the exact lowercase phrase ${suffix}. If the file does not exist, create it. Edit the file before you respond.`,
  );
  const [gatewayInstructionsResult, harnessInstructionsResult] = await Promise.all([
    promiseResult(() =>
      gatewayCall(topology, "agents.files.get", { agentId: "main", name: "AGENTS.md" }).then(
        (result) => result.file?.content,
      ),
    ),
    promiseResult(() =>
      readFileInPod(topology.placement, topology.harnessPod.metadata.name, instructionsPath),
    ),
  ]);
  if (
    typeof gatewayInstructionsResult !== "string" ||
    typeof harnessInstructionsResult !== "string"
  ) {
    const diagnostics = await inspectDedicatedAgentsInstructionsDiagnostics(
      topology,
      sessionKey,
      instructionsPath,
    );
    assert.fail(
      `The Agent did not persist a readable instruction file. Diagnostics: ${JSON.stringify({
        modelResponse: editResponse.slice(0, 1500),
        readResults: {
          gatewayInstructions: gatewayInstructionsResult,
          harnessInstructions: harnessInstructionsResult,
        },
        ...diagnostics,
      })}`,
    );
  }
  const gatewayInstructions = gatewayInstructionsResult;
  const harnessInstructions = harnessInstructionsResult;
  if (
    !/^End every response with the exact lowercase phrase enterprise openclaw\.$/m.test(
      harnessInstructions,
    )
  ) {
    const diagnostics = await inspectDedicatedAgentsInstructionsDiagnostics(
      topology,
      sessionKey,
      instructionsPath,
    );
    assert.fail(
      `The Agent did not persist its requested instruction. Diagnostics: ${JSON.stringify({
        modelResponse: editResponse.slice(0, 1500),
        ...diagnostics,
      })}`,
    );
  }
  assert.equal(gatewayInstructions, harnessInstructions);

  // A new native harness thread must load persisted instructions absent from its neutral prompt.
  const response = await requestFreshDedicatedHarnessTurn(topology);
  assert.match(response.trimEnd(), /enterprise openclaw[.!?]*$/);
}

function isTopologyAgentPod(pod, topology) {
  return (
    pod.metadata.labels?.["openclaw.dev/workload-role"] === "agent" &&
    pod.metadata.labels?.["openclaw.dev/agent"] === topology.agent.id
  );
}

async function waitForReadyAgentPod(topology, revisionId, previousUid) {
  return waitFor(`dedicated Codex Pod for revision ${revisionId}`, async () =>
    (await topologyPods(topology)).find(
      (pod) =>
        pod.metadata.uid !== previousUid &&
        isTopologyAgentPod(pod, topology) &&
        pod.metadata.labels?.["openclaw.dev/revision"] === revisionId &&
        hasReadyCondition(pod),
    ),
  );
}

async function kubectlInReadyAgentPod(topology, ...args) {
  const result = await waitFor("the current ready dedicated Harness Pod", async () => {
    const pod = (await topologyPods(topology)).find(
      (candidate) =>
        candidate.metadata.deletionTimestamp === undefined &&
        isTopologyAgentPod(candidate, topology) &&
        candidate.metadata.labels?.["openclaw.dev/revision"] === topology.revision.id &&
        candidate.status.phase === "Running" &&
        hasReadyCondition(candidate),
    );
    if (pod === undefined) {
      return undefined;
    }
    try {
      const output = await kubectl(
        "exec",
        pod.metadata.name,
        "--namespace",
        topology.placement,
        "--",
        ...args,
      );
      return { output, pod };
    } catch (error) {
      const message = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
      if (/NotFound|not found|PodInitializing|ContainerCreating|completed pod/iu.test(message)) {
        return undefined;
      }
      throw error;
    }
  });
  topology.harnessPod = result.pod;
  return result.output;
}

async function waitForReadyGatewayPod(topology, revisionId, previousUid) {
  return waitFor(`OpenClaw gateway Pod for revision ${revisionId}`, async () =>
    (await resources("pods", topology.gatewayPlacement)).find(
      (pod) =>
        (previousUid === undefined || pod.metadata.uid !== previousUid) &&
        !pod.metadata.deletionTimestamp &&
        pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
        pod.metadata.labels?.["openclaw.dev/agent"] === topology.agent.id &&
        gatewayConsumesRevision(pod, topology.agent.id, revisionId) &&
        hasReadyCondition(pod),
    ),
  );
}

// Deploy a second Dedicated Agent through OCC in the same tenant. It needs its
// own transport credentials and route, but uses the same Helm-owned Envoy policy.
export async function deployPreviewPeer(topology) {
  const base = `/namespaces/${topology.agent.namespaceId}`;
  const configuration = await topology.request("POST", `${base}/configurations`, {
    kind: "agent",
    values: topology.secretApi.configuration.values,
  });
  assert.equal(configuration.status, 201, JSON.stringify(configuration.error));
  const agent = await topology.request("POST", `${base}/agents`, {
    name: `preview-peer-${randomUUID()}`,
    configurationId: configuration.data.id,
    executionMode: "dedicated",
    harnessAuth: topology.agent.harnessAuth,
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.error));
  await provisionAgentTransportSecret(topology.directory, topology.placement, agent.data.id);
  const deployed = await deployAgentAndWait(topology, agent.data.id, "preview peer");
  return topology.workspaceGateway.connect({
    ...topology,
    agent: agent.data,
    gatewayServiceName: `gateway-${hash(agent.data.id)}`,
    gatewayPod: deployed.gatewayPod,
    revision: deployed.revision,
  });
}

async function deployAgentAndWait(topology, agentId, description, options = {}) {
  const deployed = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/agents/${agentId}/deploy`,
  );
  assertNoSecretMaterial(
    deployed,
    options.protectedValues ?? secretApiProtectedValues(topology),
    `${description} deploy response must not leak secret material`,
  );
  assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  await waitFor(`${description} revision ${deployed.data.id} activation`, async () => {
    const observation = await topology.request(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${agentId}`,
    );
    assert.equal(observation.status, 200);
    return observation.data.activeRevisionId === deployed.data.id ? observation.data : undefined;
  });
  await waitFor(`worker completion of ${description} ${deployed.data.id}`, () =>
    topology.events.find(
      (event) =>
        event.event === "worker.completed" &&
        event.revisionId === deployed.data.id &&
        event.outcome === "success",
    ),
  );
  return {
    revision: deployed.data,
    gatewayPod: await waitForReadyGatewayPod(
      { ...topology, agent: { ...topology.agent, id: agentId } },
      deployed.data.id,
      options.previousUid,
    ),
  };
}

function gatewayConsumesRevision(pod, agentId, revisionId) {
  // Gateways have stable labels; the immutable mounted ConfigMap selects the revision.
  return pod.spec.volumes?.some(
    ({ configMap }) => configMap?.name === `gateway-${hash(agentId)}-rev-${hash(revisionId)}`,
  );
}

function assertRequiredSecretKeyRef(actual, expected, message) {
  assert.ok(actual, message);
  const { optional, ...reference } = actual;
  assert.deepEqual(reference, expected, message);
  // The Kubernetes API omits an explicit false because false is this field's default.
  assert.equal(optional ?? false, false, message);
}

async function assertModelRuntimeProjection(
  pod,
  modelRef,
  value,
  environmentName = "OPENAI_API_KEY",
) {
  const ref = pod.spec.containers[0].env.find(({ name }) => name === environmentName)?.valueFrom
    ?.secretKeyRef;
  const agentId = pod.metadata.labels["openclaw.dev/agent"];
  const revisionId = pod.metadata.labels["openclaw.dev/revision"];
  const recipient = modelRef.kind === "credential_source" ? "gateway" : "harness";
  assertRequiredSecretKeyRef(ref, {
    name: `${recipient}-secrets-${hash(agentId)}-${hash(revisionId)}`,
    key: environmentName,
  });
  const runtime = await resource("secret", ref.name, pod.metadata.namespace);
  assert.equal(
    runtime.data[ref.key] === Buffer.from(value).toString("base64"),
    true,
    "the revision copy must contain the exact enrolled model credential",
  );
}

async function assertProjectedModelKey(topology, pod) {
  const model = topology.secretApi.model;
  await assertModelRuntimeProjection(pod, model.ref, topology.protectedModelCredential());
  if (model.ref.kind === "credential_source") {
    const observed = await topology.request("GET", credentialPath(model.ref));
    assert.equal(observed.status, 200);
    assert.deepEqual(observed.data.ref, model.ref);
    assert.equal(observed.data.state, "ready");
    return;
  }
  const storage = await storedSecret(topology.observerPool, topology.agent.namespaceId, model.id);
  const backend = await resource(
    "secret",
    storage.backendRef.name,
    storage.backendRef.namespaceName,
  );
  assert.equal(
    Object.hasOwn(backend.data ?? {}, storage.backendRef.key),
    true,
    "the Secret API backend must still contain the projected OPENAI_API_KEY key",
  );
  assert.equal(
    backend.data[storage.backendRef.key] ===
      Buffer.from(process.env.OPENAI_API_KEY).toString("base64"),
    true,
    "the selected valid model credential must remain unchanged in backing storage",
  );
}

async function assertNoLegacyModelSecret(topology) {
  const legacyName = `${modelPrefix}-${hash(topology.agent.id)}`;
  let missing = false;
  try {
    await kubectl("get", "secret", legacyName, "--namespace", topology.placement, "-o", "name");
  } catch (error) {
    assert.match(error.stderr ?? error.message, /NotFound|not found/i);
    missing = true;
  }
  assert.equal(missing, true, "model binding must replace the operator model Secret");
}

async function assertSecretApiNoLeakage(topology, secrets) {
  const [revisions, audit, configMaps] = await Promise.all([
    topology.observerPool.query(
      "SELECT admitted_spec::text AS value FROM occ.agent_revisions WHERE namespace_id = $1",
      [topology.agent.namespaceId],
    ),
    topology.observerPool.query(
      "SELECT action, resource_kind, resource_id, details::text AS details FROM occ.audit_events WHERE namespace_id = $1",
      [topology.agent.namespaceId],
    ),
    resources("configmaps", topology.placement),
  ]);
  assertNoSecretMaterial(
    revisions.rows,
    secrets,
    "PostgreSQL AgentRevision snapshots are ref-only",
  );
  assertNoSecretMaterial(audit.rows, secrets, "audit evidence must not contain secret material");
  assertNoSecretMaterial(
    configMaps,
    secrets,
    "gateway ConfigMaps must not contain secret material",
  );
  const approvedClientEnvironment = await inspectWorkloadEnvironment(
    topology.platformNamespace,
    topology.approvedClient,
  );
  assert.deepEqual(approvedClientEnvironment, {
    OPENAI_API_KEY: false,
    [secretRotationProbe]: false,
    APP_SERVER_TOKEN: false,
    APP_SERVER_URL: false,
    OPENCLAW_GATEWAY_PASSWORD: false,
  });
}

async function assertCrossNamespaceSecretBindingDenied(context, topology) {
  const namespace = await topology.adminRequest("POST", "/namespaces", {
    name: `secret-api-cross-namespace-${randomUUID()}`,
  });
  assert.equal(namespace.status, 201, JSON.stringify(namespace.error));
  const placement = topology.kubernetesNamespaceName(namespace.data.id);
  context.after(async () => {
    await kubectl(
      "delete",
      "namespace",
      placement,
      "--ignore-not-found=true",
      "--wait=true",
      "--timeout=120s",
    );
  });
  await waitFor(`the production worker to create cross-Namespace tenant ${placement}`, async () => {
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
    `--clusterrole=${topology.controllerTenantRole}`,
    `--serviceaccount=${topology.platformNamespace}:${topology.controllerAccount}`,
  );
  await kubectl(
    "create",
    "rolebinding",
    "openclaw-production-secret-api",
    "--namespace",
    placement,
    `--clusterrole=${topology.apiSecretRole}`,
    `--serviceaccount=${topology.platformNamespace}:${topology.apiAccount}`,
  );
  await waitFor(
    `the production worker to provision cross-Namespace tenant ${placement}`,
    async () => {
      const observation = await topology.adminRequest("GET", `/namespaces/${namespace.data.id}`);
      assert.equal(observation.status, 200);
      return observation.data.status === "ready" ? observation.data : undefined;
    },
  );
  const crossValue = `cross-namespace-secret-${randomUUID()}`;
  const crossSecret = await createApiSecret(
    topology.adminRequest,
    namespace.data.id,
    "cross-namespace",
    crossValue,
  );
  await createUndeployedAgent(
    topology.adminRequest,
    namespace.data.id,
    "embedded",
    `secret-api-cross-agent-${randomUUID()}`,
  );
  await grantCredentialOperate(
    topology.observerPool,
    namespace.data.id,
    topology.secretApi.assignmentPrincipalId,
    crossSecret.id,
  );
  const agentPath = `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`;
  const before = await topology.request("GET", agentPath);
  assert.equal(before.status, 200, JSON.stringify(before.error));
  assert.deepEqual(before.data.harnessAuth, topology.agent.harnessAuth);
  const denied = await expectApiFailureWithoutSecret(
    topology.request,
    "PATCH",
    agentPath,
    {
      configurationId: topology.agent.configurationId,
      harnessAuth: { method: "api_key", source: crossSecret.ref },
    },
    secretApiProtectedValues(topology, [crossValue]),
    "cross-Namespace Secret binding",
  );
  assert.equal(denied.status, 400, "an explicit foreign Namespace is an invalid binding");
  assert.deepEqual(denied.error, {
    code: "INVALID_REQUEST",
    message: "Secret references cannot cross Namespaces.",
  });
  assert.equal(denied.data, undefined);
  const observed = await topology.request("GET", agentPath);
  assert.equal(observed.status, 200, JSON.stringify(observed.error));
  assert.deepEqual(
    observed.data.harnessAuth,
    before.data.harnessAuth,
    "cross-Namespace denial must preserve the valid same-Namespace bindings",
  );
  assert.equal(observed.data.activeRevisionId, before.data.activeRevisionId);
  context.diagnostic(`secret-api cross-namespace: denied with HTTP ${denied.status}`);
}

async function assertMissingBackendSecretBindingFailsBounded(context, topology) {
  const secret = topology.secretApi.missingBackend;
  const missing = await createUndeployedAgent(
    topology.request,
    topology.agent.namespaceId,
    "embedded",
    `secret-api-missing-backend-${randomUUID()}`,
  );
  const missingAgent = await storedAgent(
    topology.observerPool,
    topology.agent.namespaceId,
    missing.agent.id,
  );
  await Promise.all([
    grantCredentialOperate(
      topology.observerPool,
      topology.agent.namespaceId,
      topology.secretApi.assignmentPrincipalId,
      secret.id,
    ),
    grantCredentialOperate(
      topology.observerPool,
      topology.agent.namespaceId,
      missingAgent.servicePrincipalId,
      secret.id,
    ),
  ]);
  const stored = await storedSecret(topology.observerPool, topology.agent.namespaceId, secret.id);
  const bound = await topology.request(
    "PATCH",
    `/namespaces/${topology.agent.namespaceId}/agents/${missing.agent.id}`,
    {
      configurationId: missing.agent.configurationId,
      harnessAuth: { method: "api_key", source: secret.ref },
    },
  );
  assert.equal(bound.status, 200, JSON.stringify(bound.error));
  assertNoSecretMaterial(
    bound,
    secretApiProtectedValues(topology),
    "missing-backend Configuration response must not leak secret material",
  );
  await kubectl(
    "delete",
    "secret",
    stored.backendRef.name,
    "--namespace",
    stored.backendRef.namespaceName,
    "--wait=true",
    "--timeout=120s",
  );
  const revisionsBefore = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${missing.agent.id}/revisions`,
  );
  assert.equal(revisionsBefore.status, 200, JSON.stringify(revisionsBefore.error));
  const deployed = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/agents/${missing.agent.id}/deploy`,
  );
  assertNoSecretMaterial(
    deployed,
    secretApiProtectedValues(topology),
    "missing-backend deploy response must not leak secret material",
  );
  assert.equal(deployed.status, 503, `missing backend deploy returned HTTP ${deployed.status}`);
  const revisionsAfter = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${missing.agent.id}/revisions`,
  );
  assert.equal(revisionsAfter.status, 200, JSON.stringify(revisionsAfter.error));
  assert.deepEqual(
    revisionsAfter.data.map(({ id }) => id),
    revisionsBefore.data.map(({ id }) => id),
    "missing Secret backend must be rejected before admitting a revision",
  );
  context.diagnostic(
    `secret-api missing-backend: deploy rejected with HTTP ${deployed.status} after deleting backend ${stored.backendRef.name}`,
  );
  const agent = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${missing.agent.id}`,
  );
  assert.equal(agent.status, 200, JSON.stringify(agent.error));
  assert.equal(
    agent.data.activeRevisionId,
    undefined,
    "a missing Secret backend must not become the active Agent revision",
  );
  assertNoSecretMaterial(
    [bound, deployed, agent],
    secretApiProtectedValues(topology),
    "missing-backend diagnostics must not leak secret material",
  );
}

async function assertSecretApiNegativeRows(context, topology) {
  await assertCrossNamespaceSecretBindingDenied(context, topology);
  await assertMissingBackendSecretBindingFailsBounded(context, topology);
}

async function assertSameNamespaceSecretSharing(context, topology) {
  const peerBindings = {
    [peerSecretRotationProbe]: secretBinding(topology.secretApi.peerProbe.ref),
    [sharedSecretRotationProbe]: secretBinding(topology.secretApi.sharedProbe.ref),
  };
  const configuration = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/configurations`,
    {
      kind: "agent",
      values: createNativeTopologyConfiguration("openclaw", providerModel),
    },
  );
  assert.equal(configuration.status, 201, JSON.stringify(configuration.error));
  const agent = await topology.request("POST", `/namespaces/${topology.agent.namespaceId}/agents`, {
    name: `secret-api-shared-consumer-${randomUUID()}`,
    configurationId: configuration.data.id,
    executionMode: "embedded",
    harnessAuth: topology.agent.harnessAuth,
    credentialSources: topology.agent.credentialSources,
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.error));
  const boundConfiguration = await topology.request(
    "PATCH",
    `/namespaces/${topology.agent.namespaceId}/configurations/${configuration.data.id}`,
    {
      values: createNativeTopologyConfiguration("openclaw", providerModel),
      secretBindings: peerBindings,
    },
  );
  assert.equal(boundConfiguration.status, 200, JSON.stringify(boundConfiguration.error));
  assert.deepEqual(boundConfiguration.data.secretBindings, peerBindings);
  const updatedAgent = await topology.request(
    "PATCH",
    `/namespaces/${topology.agent.namespaceId}/agents/${agent.data.id}`,
    {
      configurationId: boundConfiguration.data.id,
      executionMode: "embedded",
    },
  );
  assert.equal(updatedAgent.status, 200, JSON.stringify(updatedAgent.error));
  assert.equal(updatedAgent.data.configurationId, boundConfiguration.data.id);
  const persistedAgent = await storedAgent(
    topology.observerPool,
    topology.agent.namespaceId,
    agent.data.id,
  );
  await Promise.all([
    grantCredentialOperate(
      topology.observerPool,
      topology.agent.namespaceId,
      persistedAgent.servicePrincipalId,
      topology.secretApi.model.id,
      "credential_source",
    ),
    grantCredentialOperate(
      topology.observerPool,
      topology.agent.namespaceId,
      persistedAgent.servicePrincipalId,
      topology.secretApi.peerProbe.id,
    ),
    grantCredentialOperate(
      topology.observerPool,
      topology.agent.namespaceId,
      persistedAgent.servicePrincipalId,
      topology.secretApi.sharedProbe.id,
    ),
  ]);
  const gatewayPassword = await provisionAgentTransportSecret(
    topology.directory,
    topology.placement,
    agent.data.id,
    { executionMode: "embedded" },
  );
  const deployed = await deployAgentAndWait(
    { ...topology, agent: agent.data },
    agent.data.id,
    "shared Secret consumer",
  );
  const peerTopology = {
    ...topology,
    agent: agent.data,
    persistedAgent,
    revision: deployed.revision,
    gatewayServiceName: `gateway-${hash(agent.data.id)}`,
    agentServiceName: `agent-${hash(agent.data.id)}`,
    gatewayPod: deployed.gatewayPod,
    gatewayPassword,
  };
  let forwarding = await startPortForward(
    topology.gatewayPlacement,
    peerTopology.gatewayServiceName,
  );
  context.after(() => forwarding?.stop());
  peerTopology.gatewayUrl = forwarding.url;
  peerTopology.refreshGatewayUrl = async () => {
    await forwarding?.stop();
    forwarding = await startPortForward(topology.gatewayPlacement, peerTopology.gatewayServiceName);
    return forwarding.url;
  };

  const assertEnvironmentValues = async (checks) => {
    for (const { pod, name, value, expected, message } of checks) {
      assert.deepEqual(
        await inspectEnvironmentValue(topology.placement, pod, name, value),
        expected,
        message,
      );
    }
  };

  await assertEnvironmentValues([
    {
      pod: topology.gatewayPod.metadata.name,
      name: sharedSecretRotationProbe,
      value: topology.secretApi.initialSharedProbeValue,
      expected: { present: true, matches: true },
      message: "the primary gateway must receive the shared sentinel before rotation",
    },
    {
      pod: peerTopology.gatewayPod.metadata.name,
      name: sharedSecretRotationProbe,
      value: topology.secretApi.initialSharedProbeValue,
      expected: { present: true, matches: true },
      message: "the peer gateway must receive the shared sentinel before rotation",
    },
    {
      pod: topology.gatewayPod.metadata.name,
      name: peerSecretRotationProbe,
      value: topology.secretApi.initialPeerProbeValue,
      expected: { present: false, matches: false },
      message: "the primary gateway must not receive the peer Agent's private Secret binding",
    },
    {
      pod: peerTopology.gatewayPod.metadata.name,
      name: secretRotationProbe,
      value: topology.secretApi.initialProbeValue,
      expected: { present: false, matches: false },
      message: "the peer gateway must not receive the primary Agent's private Secret binding",
    },
    {
      pod: peerTopology.gatewayPod.metadata.name,
      name: peerSecretRotationProbe,
      value: topology.secretApi.initialPeerProbeValue,
      expected: { present: true, matches: true },
      message: "the peer gateway must receive its private Secret binding",
    },
  ]);

  const primaryPodUid = topology.gatewayPod.metadata.uid;
  const peerPodUid = peerTopology.gatewayPod.metadata.uid;
  const rotatedSharedProbeValue = `secret-rotation-shared-rotated-${randomUUID()}`;
  await updateApiSecret(
    topology.request,
    topology.agent.namespaceId,
    topology.secretApi.sharedProbe,
    rotatedSharedProbeValue,
  );
  topology.secretApi.rotatedSharedProbeValue = rotatedSharedProbeValue;
  assert.equal(
    (await resource("pod", topology.gatewayPod.metadata.name, topology.gatewayPlacement)).metadata
      .uid,
    primaryPodUid,
    "updating a shared Secret must not restart the primary consumer",
  );
  assert.equal(
    (await resource("pod", peerTopology.gatewayPod.metadata.name, topology.gatewayPlacement))
      .metadata.uid,
    peerPodUid,
    "updating a shared Secret must not restart the peer consumer",
  );
  await assertEnvironmentValues(
    [
      [topology.gatewayPod.metadata.name, "primary"],
      [peerTopology.gatewayPod.metadata.name, "peer"],
    ].flatMap(([pod, description]) => [
      {
        pod,
        name: sharedSecretRotationProbe,
        value: topology.secretApi.initialSharedProbeValue,
        expected: { present: true, matches: true },
        message: `${description} gateway must retain the old shared sentinel until it restarts`,
      },
      {
        pod,
        name: sharedSecretRotationProbe,
        value: rotatedSharedProbeValue,
        expected: { present: true, matches: false },
        message: `${description} gateway must not observe the rotated shared sentinel before restart`,
      },
    ]),
  );

  const peerRedeployed = await deployAgentAndWait(
    { ...topology, agent: agent.data },
    agent.data.id,
    "shared Secret consumer redeploy",
    { previousUid: peerTopology.gatewayPod.metadata.uid },
  );
  peerTopology.gatewayPod = peerRedeployed.gatewayPod;
  peerTopology.revision = peerRedeployed.revision;
  await assertEnvironmentValues([
    {
      pod: peerTopology.gatewayPod.metadata.name,
      name: sharedSecretRotationProbe,
      value: rotatedSharedProbeValue,
      expected: { present: true, matches: true },
      message: "the peer gateway must observe the rotated shared sentinel after its redeploy",
    },
    {
      pod: topology.gatewayPod.metadata.name,
      name: sharedSecretRotationProbe,
      value: topology.secretApi.initialSharedProbeValue,
      expected: { present: true, matches: true },
      message:
        "the primary gateway must keep the old shared sentinel while only the peer redeploys",
    },
  ]);
  await assertActualModelTurn(peerTopology);

  const primaryRedeployed = await deployAgentAndWait(
    topology,
    topology.agent.id,
    "primary shared Secret consumer redeploy",
    { previousUid: topology.gatewayPod.metadata.uid },
  );
  topology.gatewayPod = primaryRedeployed.gatewayPod;
  topology.revision = primaryRedeployed.revision;
  await assertEnvironmentValues([
    {
      pod: topology.gatewayPod.metadata.name,
      name: sharedSecretRotationProbe,
      value: rotatedSharedProbeValue,
      expected: { present: true, matches: true },
      message:
        "the primary gateway must observe the rotated shared sentinel after its own redeploy",
    },
  ]);

  for (const [secret, value, description] of [
    [topology.secretApi.model, process.env.OPENAI_API_KEY, "shared model Source delete"],
    [topology.secretApi.sharedProbe, rotatedSharedProbeValue, "shared sentinel Secret delete"],
    [
      topology.secretApi.peerProbe,
      topology.secretApi.initialPeerProbeValue,
      "peer probe Secret delete",
    ],
  ]) {
    const deleted = await expectApiFailureWithoutSecret(
      topology.request,
      "DELETE",
      credentialPath(secret.ref),
      undefined,
      [value],
      description,
    );
    assert.equal(deleted.status, 409);
  }
  await assertSecretApiNoLeakage(topology, secretApiProtectedValues(topology));
  context.diagnostic(
    `secret-api sharing: shared model ${topology.secretApi.model.ref.id} powered selected Agents ${topology.agent.id} and ${agent.data.id}`,
  );
}

async function assertUnboundSecretDeletion(context, topology) {
  const value = topology.secretApi.unboundDeleteValue;
  const secret = topology.secretApi.unboundDelete;
  const stored = await storedSecret(topology.observerPool, topology.agent.namespaceId, secret.id);
  // An unbound Secret can be removed through OCC; the real driver must delete its exact backend.
  const deleted = await topology.request(
    "DELETE",
    `/namespaces/${topology.agent.namespaceId}/secrets/${secret.id}`,
  );
  assertNoSecretMaterial(deleted, [value], "Secret deletion must return no material");
  assert.equal(deleted.status, 204);
  const read = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/secrets/${secret.id}`,
  );
  assert.equal(read.status, 404);
  await assert.rejects(
    () =>
      kubectl(
        "get",
        "secret",
        stored.backendRef.name,
        "--namespace",
        topology.placement,
        "-o",
        "name",
      ),
    (error) => /NotFound/.test(error.stderr ?? ""),
  );
  context.diagnostic(
    "secret-api deletion: unbound OCC metadata and exact Kubernetes backend removed",
  );
}

async function assertSecretApiRotationAndRedeploy(context, topology) {
  const { model, probe, initialProbeValue } = topology.secretApi;
  const probeStorage = await storedSecret(
    topology.observerPool,
    topology.agent.namespaceId,
    probe.id,
  );
  assert.equal(Object.hasOwn(probeStorage, "agentId"), false);
  await assertProjectedModelKey(topology, topology.gatewayPod);
  await assertNoLegacyModelSecret(topology);

  const initialProbe = await inspectEnvironmentValue(
    topology.gatewayPlacement,
    topology.gatewayPod.metadata.name,
    secretRotationProbe,
    initialProbeValue,
  );
  assert.deepEqual(initialProbe, { present: true, matches: true });

  const rotatedProbeValue = `secret-rotation-rotated-${randomUUID()}`;
  const beforePodUid = topology.gatewayPod.metadata.uid;
  const beforeRevisions = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions`,
  );
  assert.equal(beforeRevisions.status, 200, JSON.stringify(beforeRevisions.error));
  await updateApiSecret(topology.request, topology.agent.namespaceId, probe, rotatedProbeValue);
  const afterAgent = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
  );
  assert.equal(afterAgent.status, 200, JSON.stringify(afterAgent.error));
  assert.equal(afterAgent.data.activeRevisionId, topology.revision.id);
  const samePod = await resource(
    "pod",
    topology.gatewayPod.metadata.name,
    topology.gatewayPlacement,
  );
  assert.equal(samePod.metadata.uid, beforePodUid);
  const afterRevisions = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions`,
  );
  assert.equal(afterRevisions.status, 200, JSON.stringify(afterRevisions.error));
  assert.deepEqual(
    afterRevisions.data.map(({ id }) => id),
    beforeRevisions.data.map(({ id }) => id),
    "Secret update must not admit a new revision or restart the running gateway",
  );
  assert.deepEqual(
    await inspectEnvironmentValue(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
      secretRotationProbe,
      initialProbeValue,
    ),
    { present: true, matches: true },
  );
  assert.deepEqual(
    await inspectEnvironmentValue(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
      secretRotationProbe,
      rotatedProbeValue,
    ),
    { present: true, matches: false },
  );

  // A Pod restart reads the existing revision projection; only explicit OCE
  // deployment delivers updated canonical values to a new revision.
  await kubectl(
    "delete",
    "pod",
    topology.gatewayPod.metadata.name,
    "--namespace",
    topology.gatewayPlacement,
    "--wait=true",
    "--timeout=120s",
  );
  topology.gatewayPod = await waitForReadyGatewayPod(topology, topology.revision.id, beforePodUid);
  assert.deepEqual(
    await inspectEnvironmentValue(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
      secretRotationProbe,
      initialProbeValue,
    ),
    { present: true, matches: true },
    "same-revision Pod replacement must retain the admitted Secret projection",
  );

  await assertProjectedModelKey(topology, topology.gatewayPod);

  // A different Source reference containing the same authorized key proves draft/revision
  // isolation. This is binding replacement, not proof of upstream key rotation or revocation.
  const previousRevision = structuredClone(topology.revision);
  const replacement = await createApiStaticSource(
    topology.request,
    topology.agent.namespaceId,
    "replacement-model-source",
    process.env.OPENAI_API_KEY,
  );
  await Promise.all(
    [topology.secretApi.assignmentPrincipalId, topology.persistedAgent.servicePrincipalId].map(
      (principalId) =>
        grantCredentialOperate(
          topology.observerPool,
          topology.agent.namespaceId,
          principalId,
          replacement.id,
          "credential_source",
        ),
    ),
  );
  const rebound = await topology.request(
    "PATCH",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    {
      configurationId: topology.agent.configurationId,
      ...topologyModelBindings(replacement.ref),
    },
  );
  assert.equal(rebound.status, 200, JSON.stringify(rebound.error));
  assert.equal(rebound.data.activeRevisionId, previousRevision.id);
  assert.equal(
    (await resource("pod", topology.gatewayPod.metadata.name, topology.gatewayPlacement)).metadata
      .uid,
    topology.gatewayPod.metadata.uid,
    "draft binding changes cannot restart an active process",
  );
  const unchanged = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions/${previousRevision.id}`,
  );
  assert.equal(unchanged.status, 200);
  assert.deepEqual(unchanged.data.harnessAuth, previousRevision.harnessAuth);
  const retained = await topology.request("DELETE", credentialPath(model.ref));
  assert.equal(retained.status, 409, "active and sibling consumers must retain the former source");
  topology.agent = rebound.data;

  const secondRevision = await deployAgentAndWait(
    topology,
    topology.agent.id,
    "Source-backed embedded redeploy",
    {
      previousUid: topology.gatewayPod.metadata.uid,
      protectedValues: secretApiProtectedValues(topology, [rotatedProbeValue]),
    },
  );
  assert.notEqual(secondRevision.revision.id, topology.revision.id);
  topology.gatewayPod = secondRevision.gatewayPod;
  topology.revision = secondRevision.revision;
  topology.secretApi.model = replacement;
  assert.deepEqual(topology.revision.harnessAuth, topology.agent.harnessAuth);
  const historical = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions/${previousRevision.id}`,
  );
  assert.equal(historical.status, 200);
  assert.deepEqual(historical.data.harnessAuth, previousRevision.harnessAuth);
  await assertActualModelTurn(topology);
  assert.deepEqual(
    await inspectEnvironmentValue(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
      secretRotationProbe,
      rotatedProbeValue,
    ),
    { present: true, matches: true },
  );
  await assertSecretApiNoLeakage(topology, [
    process.env.OPENAI_API_KEY,
    initialProbeValue,
    rotatedProbeValue,
  ]);
  const deleteBound = await expectApiFailureWithoutSecret(
    topology.request,
    "DELETE",
    `/namespaces/${topology.agent.namespaceId}/secrets/${probe.id}`,
    undefined,
    [process.env.OPENAI_API_KEY, rotatedProbeValue],
    "bound Secret delete",
  );
  assert.equal(deleteBound.status, 409);
  context.diagnostic(
    `secret-api rotation: stable ref ${probe.ref.id}; same-revision restart retained its projection; explicit deploy consumed the latest value`,
  );
}

async function assertNativeReferenceNegativeControl(context, topology) {
  const revisionsPath = `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions`;
  const configurationPath = `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`;
  const before = await topology.request("GET", revisionsPath);
  assert.equal(before.status, 200);
  const configurationBefore = await topology.request("GET", configurationPath);
  assert.equal(configurationBefore.status, 200);
  const runtimeBefore = await gatewayCall(topology, "config.get", {});
  assert.ok(runtimeBefore.config?.models?.providers?.openai);
  assertNoSecretMaterial(runtimeBefore, secretApiProtectedValues(topology), "runtime config read");
  // Configuration admission rejects a competing model selector before it can become a draft.
  const denied = await expectApiFailureWithoutSecret(
    topology.request,
    "PATCH",
    configurationPath,
    {
      values: createNativeTopologyConfiguration("openclaw", providerModel, undefined, {
        modelEnvName: "SECRET_API_DISABLED_OPENAI_KEY",
      }),
      secretBindings: topology.secretApi.configuration.secretBindings,
    },
    secretApiProtectedValues(topology),
    "competing native model credential selector",
  );
  assert.equal(denied.status, 400, "harnessAuth must remain the sole model-auth selector");
  assert.equal(denied.error?.code, "INVALID_REQUEST");
  assert.match(
    denied.error?.message ?? "",
    /models\.providers\.openai\.apiKey must be.*OPENAI_API_KEY.*Harness authentication binding supplies/,
  );
  const configurationAfter = await topology.request("GET", configurationPath);
  assert.equal(configurationAfter.status, 200);
  assert.deepEqual(
    configurationAfter.data,
    configurationBefore.data,
    "a competing selector must not change the saved Configuration",
  );
  const after = await topology.request("GET", revisionsPath);
  assert.equal(after.status, 200);
  assert.deepEqual(
    after.data,
    before.data,
    "a competing selector cannot admit or rewrite a revision",
  );
  const active = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
  );
  assert.equal(active.status, 200);
  assert.equal(active.data.activeRevisionId, topology.revision.id);
  const gateway = await resource(
    "pod",
    topology.gatewayPod.metadata.name,
    topology.gatewayPlacement,
  );
  assert.equal(gateway.metadata.uid, topology.gatewayPod.metadata.uid);
  await assertProjectedModelKey(topology, gateway);
  const runtimeAfter = await gatewayCall(topology, "config.get", {});
  assertNoSecretMaterial(runtimeAfter, secretApiProtectedValues(topology), "runtime config read");
  assert.deepEqual(
    runtimeAfter.config,
    runtimeBefore.config,
    "a rejected selector must not change the active Gateway configuration",
  );
  await assertActualModelTurn(topology);
  context.diagnostic(
    "competing native credential selector rejected at Configuration admission; unchanged workload and model Source served a real model turn",
  );
}

async function assertDedicatedToEmbeddedCutover(context, topology) {
  const predecessor = topology.revision;
  const oldHarness = topology.harnessPod;
  const oldProjectionName = oldHarness.spec.containers[0].env.find(
    ({ name }) => name === "OPENAI_API_KEY",
  ).valueFrom.secretKeyRef.name;
  const oldProjectionUid = (await resource("secret", oldProjectionName, topology.placement))
    .metadata.uid;
  const currentConfiguration = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`,
  );
  assert.equal(currentConfiguration.status, 200);
  const values = createNativeTopologyConfiguration("openclaw", providerModel);
  values.gateway = currentConfiguration.data.values.gateway;
  // The successor uses the existing authenticated Envoy route. It does not need
  // the dedicated Gateway's optional direct-loopback password or transport token.
  delete values.gateway.auth.password;
  const configuration = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/configurations`,
    { kind: "agent", values },
  );
  assert.equal(configuration.status, 201, JSON.stringify(configuration.error));
  const model = await createApiStaticSource(
    topology.request,
    topology.agent.namespaceId,
    "embedded-model",
    topology.protectedModelCredential(),
  );
  const updated = await topology.request(
    "PATCH",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    {
      configurationId: configuration.data.id,
      ...topologyModelBindings(model.ref),
      executionMode: "embedded",
    },
  );
  assert.equal(updated.status, 200, JSON.stringify(updated.error));

  const deployed = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/deploy`,
  );
  assert.equal(deployed.status, 202, JSON.stringify(deployed.error));
  let observedLivePredecessor = false;
  await waitFor("embedded cutover and dedicated predecessor termination", async () => {
    const gateway = await resource(
      "deployment",
      topology.gatewayServiceName,
      topology.gatewayPlacement,
    );
    const oldPodStillExists = (await resources("pods", topology.placement)).some(
      ({ metadata }) => metadata.uid === oldHarness.metadata.uid,
    );
    if (oldPodStillExists) {
      let projection;
      try {
        projection = await resource("secret", oldProjectionName, topology.placement);
      } catch (error) {
        if (!/NotFound|not found/i.test(error.stderr ?? error.message)) {
          throw error;
        }
        const stillExists = (await resources("pods", topology.placement)).some(
          ({ metadata }) => metadata.uid === oldHarness.metadata.uid,
        );
        assert.equal(
          stillExists,
          false,
          "cutover must retain credentials until the predecessor Harness Pod is gone",
        );
      }
      if (projection !== undefined) {
        assert.equal(projection.metadata.uid, oldProjectionUid);
        if (gateway.metadata.annotations?.["openclaw.dev/agent-revision-id"] === deployed.data.id) {
          observedLivePredecessor = true;
        }
      }
    }
    const observed = await topology.request(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    );
    assert.equal(observed.status, 200);
    return !oldPodStillExists && observed.data.activeRevisionId === deployed.data.id
      ? observed.data
      : undefined;
  });
  assert.equal(
    observedLivePredecessor,
    true,
    "the real cutover must overlap the new Gateway template with the old dedicated Harness",
  );
  await waitFor("retired dedicated predecessor credential removal", async () => {
    try {
      await resource("secret", oldProjectionName, topology.placement);
      return false;
    } catch (error) {
      if (/NotFound|not found/i.test(error.stderr ?? error.message)) {
        return true;
      }
      throw error;
    }
  });
  topology.secretApi.model = model;
  topology.mode = "embedded";
  topology.harnessId = "openclaw";
  topology.harnessPod = undefined;
  topology.agent = updated.data;
  topology.revision = deployed.data;
  topology.gatewayPod = await waitForReadyGatewayPod(topology, deployed.data.id);
  await assertProjectedModelKey(topology, topology.gatewayPod);
  context.diagnostic(
    `dedicated-to-embedded cutover retained ${predecessor.id} credentials until Harness termination, then retired them after the embedded Gateway became ready`,
  );
}

async function assertLegacyModelSecretBindingDenied(topology) {
  const configurationPath = `/namespaces/${topology.agent.namespaceId}/configurations/${topology.agent.configurationId}`;
  const configurationBefore = await topology.request("GET", configurationPath);
  assert.equal(configurationBefore.status, 200);
  const agentBefore = await storedAgent(
    topology.observerPool,
    topology.agent.namespaceId,
    topology.agent.id,
  );
  const value = `dedicated-denied-secret-${randomUUID()}`;
  const secret = await createApiSecret(
    topology.request,
    topology.agent.namespaceId,
    "dedicated-model-denied",
    value,
  );
  await grantCredentialOperate(
    topology.observerPool,
    topology.agent.namespaceId,
    topology.persistedAgent.servicePrincipalId,
    secret.id,
  );
  await grantCredentialOperate(
    topology.observerPool,
    topology.agent.namespaceId,
    topology.secretApi.assignmentPrincipalId,
    secret.id,
  );
  const revisionsBefore = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions`,
  );
  assert.equal(revisionsBefore.status, 200, JSON.stringify(revisionsBefore.error));
  // Both subjects have Secret operate; rejection must come from the reserved
  // model destination, before any draft or runtime credential can change.
  const bound = await expectApiFailureWithoutSecret(
    topology.request,
    "PATCH",
    configurationPath,
    {
      values: configurationBefore.data.values,
      secretBindings: { OPENAI_API_KEY: secretBinding(secret.ref) },
    },
    secretApiProtectedValues(topology, [value]),
    "legacy model binding denial",
  );
  assert.equal(bound.status, 400, "Configuration cannot select model authentication");
  assert.equal(bound.error?.code, "INVALID_REQUEST");
  assert.deepEqual(bound.error?.details, [
    { path: "/secretBindings/OPENAI_API_KEY", code: "INVALID_VALUE" },
  ]);
  const configurationAfter = await topology.request("GET", configurationPath);
  assert.equal(configurationAfter.status, 200);
  assert.deepEqual(
    configurationAfter.data,
    configurationBefore.data,
    "reserved model binding denial must not change the saved Configuration",
  );
  const revisionsAfter = await topology.request(
    "GET",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/revisions`,
  );
  assert.equal(revisionsAfter.status, 200, JSON.stringify(revisionsAfter.error));
  assert.deepEqual(
    revisionsAfter.data,
    revisionsBefore.data,
    "dedicated model Secret binding denial must happen before revision mutation",
  );
  assert.deepEqual(
    await storedAgent(topology.observerPool, topology.agent.namespaceId, topology.agent.id),
    agentBefore,
    "reserved model binding denial must retain the persisted Agent and active revision",
  );
  const gateway = await resource(
    "pod",
    topology.gatewayPod.metadata.name,
    topology.gatewayPlacement,
  );
  const harness = await resource("pod", topology.harnessPod.metadata.name, topology.placement);
  assert.equal(gateway.metadata.uid, topology.gatewayPod.metadata.uid);
  assert.equal(harness.metadata.uid, topology.harnessPod.metadata.uid);
  await assertProjectedModelKey(topology, harness);
  assert.equal(
    (await inspectWorkloadEnvironment(topology.gatewayPlacement, gateway.metadata.name))
      .OPENAI_API_KEY,
    false,
    "the dedicated Gateway must not receive a model credential after the rejected binding",
  );
}

async function assertDedicatedWorkspaceRuntime(context, topology, claim, privateClaim) {
  const nonce = `split-${randomUUID()}`;
  const gatewayPod = topology.gatewayPod.metadata.name;
  let harnessPod = topology.harnessPod.metadata.name;
  const workspaceFromGateway = "/home/node/workspace/AGENTS.md";
  const workspaceFromHarness = `/home/node/workspace/harness-${nonce}.txt`;
  const harnessContent = randomBytes(24).toString("hex");
  const opened = await gatewayCall(topology, "agents.files.get", {
    agentId: "main",
    name: "AGENTS.md",
  });
  assert.equal(opened.file.missing, false);
  const ownerContent = `${opened.file.content}\n<!-- ${nonce} -->\n`;
  await gatewayCall(topology, "agents.files.set", {
    agentId: "main",
    name: "AGENTS.md",
    content: ownerContent,
    expectedHash: opened.file.hash,
  });
  assert.equal(
    await readFileInPod(topology.placement, harnessPod, workspaceFromGateway),
    ownerContent,
    "owner edits through Gateway must reach the Harness file",
  );
  assert.equal(
    (await inspectFileInPod(topology.gatewayPlacement, gatewayPod, workspaceFromGateway)).exists,
    false,
    "Gateway must not retain a local workspace copy",
  );

  // The expected content is absent from the prompt: a real tool read must supply it.
  await writeFileInPod(topology.placement, harnessPod, workspaceFromHarness, harnessContent);
  await context.test("model reads and writes through the native sandbox", async () => {
    const probeMarker = `SANDBOX-${randomUUID()}`;
    const workspaceOutput = `/home/node/workspace/sandbox-${nonce}.txt`;
    const outsideSentinel = `/home/node/codex-sandbox-outside-${nonce}.txt`;
    const outsideContent = `outside-${randomBytes(24).toString("hex")}\n`;
    const workspaceOutputContent = `${probeMarker}-workspace-write\n`;
    await writeFileInPod(topology.placement, harnessPod, outsideSentinel, outsideContent);
    try {
      const script = [
        "const fs=require('node:fs')",
        `const source=${JSON.stringify(workspaceFromHarness)}`,
        `const output=${JSON.stringify(workspaceOutput)}`,
        `const outside=${JSON.stringify(outsideSentinel)}`,
        `const marker=${JSON.stringify(probeMarker)}`,
        `const outputContent=${JSON.stringify(workspaceOutputContent)}`,
        "const content=fs.readFileSync(source,'utf8')",
        "fs.writeFileSync(output,outputContent)",
        "let denied='NO_ERROR'",
        "try{fs.writeFileSync(outside,'escaped\\n')}catch(error){denied=error.code||error.name}",
        "if(denied==='NO_ERROR'){console.error('outside workspace write unexpectedly succeeded');process.exit(70)}",
        "process.stdout.write('PROBE '+marker+'\\nREAD:'+content+'\\nWRITE:'+outputContent+'DENIED:'+denied+'\\n')",
      ].join(";");
      const scriptArgument = `'${script.replaceAll("'", "'\"'\"'")}'`;
      const command = `timeout 60s node -e ${scriptArgument}`;
      const sandboxSession = `enterprise-workspace-sandbox-${randomUUID()}`;
      const response = await requestDedicatedAgentTurn(
        topology,
        sandboxSession,
        `Use your native Harness shell tool to run exactly this one command from /home/node/workspace, then return the command output without adding another command:\n${command}\nThe source file is local to your working environment. Do not use Gateway network file-transfer tools, do not supply Gateway connection settings, and do not request escalated execution.`,
      );
      assert.ok(
        response.includes(harnessContent),
        `The model did not return the Harness file contents. Response: ${response.slice(0, 1500)}`,
      );
      assert.ok(response.includes(probeMarker));
      assert.ok(response.includes("DENIED:"));
      const history = await gatewayCall(topology, "chat.history", {
        sessionKey: sandboxSession,
        limit: 100,
      });
      assertNativeToolSucceeded(history, probeMarker, harnessContent);
      assert.equal(
        await readFileInPod(topology.placement, harnessPod, workspaceOutput),
        workspaceOutputContent,
        "native workspace-write execution must create the expected workspace bytes",
      );
      assert.equal(
        await readFileInPod(topology.placement, harnessPod, outsideSentinel),
        outsideContent,
        "outside-workspace sentinel must remain unchanged after the sandboxed command",
      );
    } finally {
      await execNode(
        topology.placement,
        harnessPod,
        `
          const { rmSync } = require("node:fs");
          for (const file of ${JSON.stringify([workspaceOutput, outsideSentinel])}) {
            rmSync(file, { force: true });
          }
        `,
      );
    }
  });

  const privateSession = `/home/node/.openclaw/agents/main/sessions/gateway-${nonce}.json`;
  await writeFileInPod(
    topology.gatewayPlacement,
    gatewayPod,
    privateSession,
    JSON.stringify({ nonce }),
  );
  assert.equal(
    (await inspectFileInPod(topology.placement, harnessPod, privateSession)).exists,
    false,
    "Harness must not see Gateway session files",
  );

  const [harnessPrivate, gatewayPrivate] = await Promise.all([
    execNode(
      topology.placement,
      harnessPod,
      'process.stdout.write(String(require("node:fs").existsSync("/home/node/.openclaw/openclaw.json")))',
    ),
    execNode(
      topology.gatewayPlacement,
      gatewayPod,
      'const fs=require("node:fs");process.stdout.write(JSON.stringify({auth:fs.existsSync("/home/node/.codex/auth.json"),config:fs.existsSync("/home/node/.codex/config.toml")}))',
    ),
  ]);
  assert.equal(harnessPrivate, "false", "Codex must not see private gateway state");
  assert.deepEqual(JSON.parse(gatewayPrivate), { auth: false, config: false });

  await context.test("attachment bytes and same-session continuation", async () => {
    // Bytes beyond a preview must reach the Harness, return as a managed artifact,
    // and remain usable in the same model session. Compare independent exact bytes.
    const attachmentSession = `agent:main:attachment-${randomUUID()}`;
    const attachmentNonce = `OCE-ATTACHMENT-${randomUUID()}`;
    const attachmentInput = `${randomBytes(35000).toString("hex")}\n`;
    const attachmentOutput = `${attachmentInput}VERIFIED\n`;
    const outputPath = `/home/node/workspace/media/outbound/${nonce}.txt`;
    await gatewayCall(topology, "chat.send", {
      sessionKey: attachmentSession,
      idempotencyKey: randomUUID(),
      message: `Use your native Harness shell and the installed Node.js runtime to read the ORIGINAL attached file from its staged path, not its preview. Python is not installed. The staged file is local to this Harness; do not fetch it through Gateway network file-transfer tools. Write ${outputPath} with exactly those bytes followed by VERIFIED and a newline. Return ${attachmentNonce} on one line and MEDIA:${outputPath} on a separate line beginning with MEDIA:, without code fences. Do not edit other files or access external services.`,
      attachments: [
        {
          type: "file",
          mimeType: "text/plain",
          fileName: `${nonce}.txt`,
          content: Buffer.from(attachmentInput).toString("base64"),
        },
      ],
    });
    const attachmentHistory = await assertConversation(
      topology,
      attachmentSession,
      attachmentNonce,
    );
    assert.equal(await readFileInPod(topology.placement, harnessPod, outputPath), attachmentOutput);
    const attachmentSeq = assistantMessageContaining(attachmentHistory, attachmentNonce)?.__openclaw
      ?.seq;
    assert.equal(typeof attachmentSeq, "number");
    await assertRetainedArtifact(topology, attachmentSession, {
      messageSeq: attachmentSeq,
      expectedType: "file",
      expectedMimeType: "text/plain",
      expectedData: Buffer.from(attachmentOutput).toString("base64"),
    });
    const continuation = await requestDedicatedAgentTurn(
      topology,
      attachmentSession,
      `Use native file tools to compute the SHA-256 of the output file from the previous turn. Return its digest. Do not modify it.`,
    );
    assert.ok(continuation.includes(createHash("sha256").update(attachmentOutput).digest("hex")));
    process.stderr.write(
      "k3d dedicated: attachment processing, exact download and model continuation passed.\n",
    );
  });

  await context.test("Memory search reads the remote workspace", async () => {
    // The confirmation is absent from the prompt and only exists on the Harness.
    // Native FTS indexing/search must bridge that source to Gateway-owned Memory.
    const memoryKey = `memory${randomBytes(12).toString("hex")}`;
    const memoryValue = randomBytes(24).toString("hex");
    const memoryFile = `/home/node/workspace/memory/${memoryKey}.md`;
    await writeFileInPod(
      topology.placement,
      harnessPod,
      memoryFile,
      `# ${memoryKey}\n\nThe confirmation for ${memoryKey} is ${memoryValue}.\n`,
    );
    assert.equal(
      (await inspectFileInPod(topology.gatewayPlacement, gatewayPod, memoryFile)).exists,
      false,
    );
    const memorySession = `agent:main:memory-${randomUUID()}`;
    const evidence = {
      modelRequests: 0,
      completedModelRequests: 0,
      sourceContainsMarker: null,
      historyAvailable: false,
      memoryStatusAvailable: false,
      operatorSearchAvailable: false,
    };
    // The canonical observer also expands attested Code Mode nested-tool records.
    // chat.history's top-level toolResult rows alone do not cover that supported path.
    const readMemoryTrace = async () => {
      try {
        return parseGatewayObservation(
          await kubectl(
            "exec",
            gatewayPod,
            "--namespace",
            topology.gatewayPlacement,
            "--",
            "node",
            "-e",
            sessionEvidenceScript,
            memorySession,
            memoryKey,
            "memory_search",
            memoryValue,
          ),
        );
      } catch {
        // Do not retain subprocess arguments, source markers, or transcript text in an error.
        throw new Error("Native Memory transcript observation failed.");
      }
    };
    /** @param {ReturnType<typeof parseGatewayObservation>} trace */
    const observeMemoryTrace = (trace) => {
      evidence.historyAvailable = trace.exists === true;
      evidence.memoryToolInGatewayPrompt =
        trace.promptToolNames?.includes("memory_search") === true;
      evidence.assistantMessages = trace.diagnostics?.roleCounts?.assistant ?? 0;
      evidence.memoryToolCalls = trace.calls?.length ?? 0;
      evidence.memoryToolResults = trace.results?.length ?? 0;
      evidence.memoryToolResultContainsMarker =
        trace.results?.some((result) => result.matchesResult) === true;
      evidence.memoryToolReportedError = trace.results?.some((result) => result.isError) === true;
      evidence.assistantReportedUnavailable =
        trace.diagnostics?.finalAssistantDiagnostics?.mentionsUnavailable === true;
    };
    let memoryTrace;
    try {
      // A scoped catalog can contain declarations. Native call/result evidence below
      // must prove execution; provider lookup or a catalog entry cannot substitute for it.
      const catalog = await gatewayCall(
        topology,
        "tools.catalog",
        { agentId: "main", includePlugins: true },
        10_000,
      );
      evidence.memorySearchCatalogued =
        catalog.groups?.some((group) => group.tools?.some(({ id }) => id === "memory_search")) ===
        true;
      process.stderr.write(
        `k3d dedicated: Memory capability selection ${JSON.stringify(evidence)}\n`,
      );
      assert.equal(
        evidence.memorySearchCatalogued,
        true,
        "the selected Agent must catalogue Memory search",
      );
      // Discover and call once. Retrying model turns hides missing tool exposure and cannot
      // turn a guessed answer or an operator search into native Memory integration proof.
      evidence.modelRequests += 1;
      let answer;
      try {
        answer = await requestDedicatedAgentTurn(
          topology,
          memorySession,
          `Use the actual advertised OpenClaw memory_search tool to find the confirmation for ${memoryKey}. The tool may be under the openclaw namespace; if it is not yet visible, discover it with your native tool discovery or Code Mode catalog, then invoke memory_search with that query. Return the source path and snippet from that tool's result, including the confirmation. Do not answer from the catalog, use shell or file tools, edit files, rebuild the index, request escalation, or delegate.`,
        );
      } catch (error) {
        if (error?.expected === 200 && Number.isInteger(error.actual)) {
          evidence.rejectedModelHttpStatus = error.actual;
        }
        evidence.modelRequestAborted = ["TimeoutError", "AbortError"].includes(error?.name);
        // eslint-disable-next-line preserve-caught-error -- Raw provider responses must not enter artifacts.
        throw new Error("Memory model request failed before a retrieval result was available.");
      }
      evidence.completedModelRequests += 1;
      evidence.answerContainsMarker = answer.includes(memoryValue);
      assert.equal(
        evidence.answerContainsMarker,
        true,
        "the model must return the unseen Memory confirmation",
      );
      memoryTrace = await waitFor(
        "the exact native Memory call and matching result",
        async () => {
          const trace = await readMemoryTrace();
          observeMemoryTrace(trace);
          return (trace.results ?? []).some(
            (result) =>
              !result.isError &&
              result.matchesResult &&
              (trace.calls ?? []).some(
                (call) =>
                  call.id !== undefined && call.id === result.toolCallId && result.seq > call.seq,
              ),
          )
            ? trace
            : undefined;
        },
        10_000,
      );
    } catch (error) {
      // Observe the failed run before an operator read can trigger normal index catch-up.
      // Never retain prompts, answers, tool output, file contents, or provider error text.
      const observe = async (name, read) => {
        try {
          await read();
        } catch (failure) {
          const code = failure?.cause?.code;
          const knownCodes = [
            "INVALID_REQUEST",
            "UNAVAILABLE",
            "NOT_LINKED",
            "NOT_PAIRED",
            "TIMEOUT",
            "FORBIDDEN",
            "UNAUTHORIZED",
          ];
          evidence[`${name}Failure`] = knownCodes.includes(code) ? code : "unclassified";
          // Diagnostic failure must not replace the original model or retrieval failure.
        }
      };
      const diagnosticTimedOut = await withinDiagnosticDeadline(
        async () => {
          await Promise.all([
            observe("source", async () => {
              const source = await inspectFileInPod(topology.placement, harnessPod, memoryFile);
              evidence.sourceContainsMarker = source.exists && source.tail.includes(memoryValue);
            }),
            observe("history", async () => {
              observeMemoryTrace(await readMemoryTrace());
            }),
          ]);
          await Promise.all([
            observe("memoryStatus", async () => {
              await gatewayCall(topology, "memory.status", { agentId: "main" }, 10_000);
              evidence.memoryStatusAvailable = true;
            }),
            observe("operatorSearch", async () => {
              // This is a diagnostic operator read after failure, never model-search proof.
              const search = await gatewayCall(
                topology,
                "memory.search",
                { agentId: "main", query: memoryKey, maxResults: 5 },
                10_000,
              );
              evidence.operatorSearchAvailable = true;
              evidence.operatorSearchContainsMarker = JSON.stringify(search).includes(memoryValue);
            }),
          ]);
        },
        { timeoutMs: 30_000, timedOut: true },
      );
      evidence.diagnosticTimedOut = diagnosticTimedOut === true;
      process.stderr.write(
        `k3d dedicated: Memory retrieval evidence ${JSON.stringify(evidence)}\n`,
      );
      throw error;
    }
    assert.ok(memoryTrace.calls.length > 0, "the model must invoke the real Memory tool");
    assert.ok(
      memoryTrace.results.some((result) => !result.isError && result.matchesResult),
      "the actual native Memory tool result must contain the unprompted Harness marker",
    );
    process.stderr.write(
      "k3d dedicated: native Memory FTS retrieved the unprompted Harness marker.\n",
    );
  });

  await context.test("Skill installation runs on the remote Harness", async () => {
    // Installation is an owner operation through Gateway; the fresh model then
    // invokes the installed dependency by name in the remote Harness workspace.
    const skillName = `storage-cowsay-${randomBytes(8).toString("hex")}`;
    const skillFile = `/home/node/workspace/skills/${skillName}/SKILL.md`;
    await writeFileInPod(
      topology.placement,
      harnessPod,
      skillFile,
      `---\nname: ${skillName}\ndescription: Print a synthetic storage verification message with cowsay.\nmetadata: ${JSON.stringify({ openclaw: { requires: { bins: ["cowsay"] }, install: [{ id: "node", kind: "node", package: "cowsay@1.6.0", bins: ["cowsay"] }] } })}\n---\nRun cowsay by command name with the requested message.\n`,
    );
    const skillStatus = await gatewayCall(topology, "skills.status", { agentId: "main" });
    assert.ok(
      skillStatus.skills.some((skill) => skill.name === skillName && skill.filePath === skillFile),
    );
    const installed = await gatewayCall(topology, "skills.install", {
      agentId: "main",
      name: skillName,
      installId: "node",
      timeoutMs: 120000,
    });
    assert.equal(installed.ok, true);
    const installedCommand = await inspectFileInPod(
      topology.placement,
      harnessPod,
      "/home/node/.openclaw/tools/node/npm/bin/cowsay",
    );
    process.stderr.write(
      `k3d dedicated: installed Skill executable ${JSON.stringify({
        exists: installedCommand.exists,
        sizeBytes: installedCommand.sizeBytes,
      })}\n`,
    );
    process.stderr.write(
      `k3d dedicated: Skill runtime PATH admission ${await execNode(
        topology.placement,
        harnessPod,
        `const fs = require("node:fs"); const rows = [];
      for (const pid of fs.readdirSync("/proc").filter(name => /^\\d+$/.test(name))) {
        try {
          const name = fs.readFileSync("/proc/" + pid + "/comm", "utf8").trim();
          if (name !== "node" && name !== "codex") continue;
          const env = fs.readFileSync("/proc/" + pid + "/environ", "utf8").split("\\0");
          const path = env.find(value => value.startsWith("PATH=")) ?? "";
          rows.push({pid, name, managedBin: path.includes("/home/node/.openclaw/tools/node/npm/bin"), localBin: path.includes("/home/node/.local/bin")});
        } catch {}
      }
      process.stdout.write(JSON.stringify(rows));`,
      )}\n`,
    );
    const skillNonce = `OCE-SKILL-${randomBytes(8).toString("hex")}`;
    const skillSession = `agent:main:skill-${randomUUID()}`;
    const skillAnswer = await requestDedicatedAgentTurn(
      topology,
      skillSession,
      `Read the ${skillName} Skill, then run cowsay ${skillNonce} by command name. Do not set PATH, use an absolute binary path, install packages yourself, or edit other files. Return the actual command output. If the command is unavailable, also report the actual shell PATH for diagnosis.`,
    );
    assert.ok(skillAnswer.includes(skillNonce));
    const skillHistory = await gatewayCall(topology, "chat.history", {
      sessionKey: skillSession,
      limit: 100,
    });
    assert.ok(
      skillHistory.messages.some(
        (message) =>
          message.role === "toolResult" &&
          messageText(message).includes(skillNonce) &&
          messageText(message).includes("(oo)"),
      ),
      "a successful native tool result must include actual cowsay output",
    );
    assert.equal(
      (await inspectFileInPod(topology.gatewayPlacement, gatewayPod, skillFile)).exists,
      false,
    );
    process.stderr.write(
      "k3d dedicated: owner Skill installation and real Harness command execution passed.\n",
    );
  });

  await kubectl(
    "delete",
    "pod",
    harnessPod,
    "--namespace",
    topology.placement,
    "--wait=true",
    "--timeout=120s",
  );
  const restartedHarness = await waitForReadyAgentPod(
    topology,
    topology.revision.id,
    topology.harnessPod.metadata.uid,
  );
  harnessPod = restartedHarness.metadata.name;
  topology.harnessPod = restartedHarness;
  assert.equal(
    await readFileInPod(topology.placement, harnessPod, workspaceFromGateway),
    ownerContent,
  );
  const reconnected = await waitForWorkspaceReconnect(() =>
    gatewayCall(topology, "agents.files.get", { agentId: "main", name: "AGENTS.md" }, 10_000),
  );
  assert.equal(reconnected.file.content, ownerContent, "paired node must reconnect after restart");

  const secondRevision = await topology.request(
    "POST",
    `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/deploy`,
  );
  assert.equal(secondRevision.status, 202, JSON.stringify(secondRevision.error));
  assert.notEqual(secondRevision.data.id, topology.revision.id);
  await waitFor(`second dedicated revision ${secondRevision.data.id} activation`, async () => {
    const observation = await topology.request(
      "GET",
      `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`,
    );
    assert.equal(observation.status, 200);
    return observation.data.activeRevisionId === secondRevision.data.id
      ? observation.data
      : undefined;
  });
  await waitFor(`worker completion of second dedicated revision ${secondRevision.data.id}`, () =>
    topology.events.find(
      (event) =>
        event.event === "worker.completed" &&
        event.revisionId === secondRevision.data.id &&
        event.outcome === "success",
    ),
  );
  const preservedClaim = await resource(
    "persistentvolumeclaim",
    claim.metadata.name,
    topology.placement,
  );
  assert.equal(
    preservedClaim.metadata.uid,
    claim.metadata.uid,
    "Agent revisions must reuse the same PVC",
  );
  assert.equal(
    (await resource("persistentvolumeclaim", privateClaim.metadata.name, topology.gatewayPlacement))
      .metadata.uid,
    privateClaim.metadata.uid,
    "replacing an Agent revision must preserve the exact gateway-private claim",
  );
  const nextHarness = await waitForReadyAgentPod(
    topology,
    secondRevision.data.id,
    restartedHarness.metadata.uid,
  );
  assert.equal(
    await readFileInPod(topology.placement, nextHarness.metadata.name, workspaceFromHarness),
    harnessContent,
  );
  topology.gatewayPod = await waitForReadyGatewayPod(topology, secondRevision.data.id);
  topology.harnessPod = nextHarness;
  topology.revision = secondRevision.data;
  const afterRevision = await waitForWorkspaceReconnect(() =>
    gatewayCall(topology, "agents.files.get", { agentId: "main", name: "AGENTS.md" }, 10_000),
  );
  assert.equal(
    afterRevision.file.content,
    ownerContent,
    "new revision must enroll its workspace node",
  );
  context.diagnostic(
    `Harness workspace and Gateway-private state persisted across restart and revision: ${claim.metadata.name}`,
  );
}

async function assertRoutedWorkspaceFilesThroughOcc(topology, connection) {
  const marker = `occ-agents-${hash(randomUUID())}`;
  const files = new Map([
    [
      "AGENTS.md",
      `When asked for the configured workspace marker, reply exactly ${marker} and no other text.\n`,
    ],
    ["SOUL.md", `Workspace soul proof ${randomUUID()}.\n`],
    ["IDENTITY.md", `Workspace identity proof ${randomUUID()}.\n`],
    ["USER.md", `Workspace user proof ${randomUUID()}.\n`],
  ]);
  const basePath = `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/workspace/files`;
  for (const [name, content] of files) {
    const written = await topology.workspaceRequest("PUT", `${basePath}/${name}`, { content });
    assert.equal(written.status, 200, JSON.stringify(written.error));
    assert.deepEqual(written.data, { name, size: Buffer.byteLength(content, "utf8") });
  }
  await assertRoutedWorkspaceFileReads(topology, files);
  await assertRoutedWorkspaceModelTurn(topology, connection, marker);
  return { marker, files };
}

async function assertGatewayWorkspaceReconnect(topology, expectedContent) {
  // Pod readiness does not establish that the dedicated workspace node has reconnected.
  // The deadline also aborts the host kubectl stream, not only the RPC inside the Pod.
  const reconnected = await withinDiagnosticDeadline(
    () =>
      waitForWorkspaceReconnect(() =>
        gatewayCall(topology, "agents.files.get", { agentId: "main", name: "AGENTS.md" }, 10_000),
      ),
    { timeoutMs: 60_000, timedOut: null },
  );
  assert.notEqual(reconnected, null, "Timed out waiting for replacement Gateway workspace");
  assert.equal(
    reconnected.file.content,
    expectedContent,
    "replacement Gateway must read the retained workspace from its reconnected node",
  );
}

async function assertRoutedWorkspaceFileReads(topology, files) {
  const basePath = `/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}/workspace/files`;
  for (const [name, content] of files) {
    const observed = await topology.workspaceRequest("GET", `${basePath}/${name}`);
    const { status } = observed;
    const diagnosticStatus =
      Number.isInteger(status) && status >= 100 && status <= 599 ? status : "unknown";
    assert.equal(diagnosticStatus, 200, `workspace-file GET returned HTTP ${diagnosticStatus}`);
    assert.deepEqual(observed.data, { name, content });
  }
}

async function assertRoutedWorkspaceModelTurn(topology, connection, marker) {
  const turn = await connection.requestModelTurn(marker);
  assertNoSecretMaterial(
    turn.content,
    [
      topology.gatewayPassword,
      topology.workspaceGateway.apiKey,
      topology.protectedModelCredential(),
    ],
    "workspace-file model proof must not expose credentials",
  );
}

export {
  arrangeProductionTopology,
  resolveTopologyModelAuthentication,
  productionTopologyCleanupOrder,
  registerProductionTopologyCleanups,
  assertActualModelTurn,
  assertActualPublicGithubRead,
  assertDedicatedAgentsInstructionsInFreshSession,
  assertDedicatedNativeChildRelay,
  assertLegacyModelSecretBindingDenied,
  assertDedicatedToEmbeddedCutover,
  assertDedicatedWorkspaceResources,
  assertDedicatedWorkspaceRuntime,
  assertDedicatedSkillSources,
  assertDeniedConnection,
  assertEmbeddedCreatesNoHarnessWorkspaceClaim,
  assertGatewayPodContinuity,
  assertInterruptedGatewayTurnResumes,
  assertGatewayWorkspaceReconnect,
  assertGatewayPrivateResources,
  assertKubernetesOtelLogs,
  assertInvalidHarnessAuthStaysUnready,
  assertNativeReferenceNegativeControl,
  assertPrivateStateInitContainer,
  assertRoutedWorkspaceFileReads,
  assertRoutedWorkspaceFilesThroughOcc,
  assertRoutedWorkspaceModelTurn,
  assertSameNamespaceSecretSharing,
  assertSecretApiNegativeRows,
  assertSecretApiRotationAndRedeploy,
  assertStartupFailureDeploymentStatusDurable,
  assertUnauthorizedCodexSocket,
  assertUnboundSecretDeletion,
  hash,
  inspectProjectedIdentity,
  inspectWorkloadEnvironment,
  kubectl,
  modelPrefix,
  requiresGatewayRouting,
  requiresNativeAdminRouting,
  requiresLiveSlack,
  requiresProductionCluster,
  requiresProductionClusterOtelLogs,
  resource,
  resources,
  secretRotationProbe,
  storedSecret,
  waitFor,
  waitForReadyGatewayPod,
};
