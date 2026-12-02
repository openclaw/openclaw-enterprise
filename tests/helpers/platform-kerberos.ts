import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createHash, randomBytes, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { postgresImage } from "../../scripts/ci/fixture-support-images.ts";
import { boundedTeardown } from "./bounded-teardown.ts";
import { installProductionHelmControlPlane } from "./production-helm-real.ts";
import { runFixtureCommand, type FixtureRun } from "./production-rehearsal-custody.ts";
import {
  createKubernetesClient,
  createKubernetesInstallationConfiguration,
  createRealKubernetesFixture,
  validateExplicitK3dLoopbackContext,
} from "./kubernetes-real.ts";
import { createNativeTopologyConfiguration } from "./topology-launch-configuration.ts";
import { productionTuiProxyCommand, productionTuiProxyData } from "./production-tui-proxy.ts";
import { createProductionTuiRequest, ProductionTuiRequestError } from "./production-tui-request.ts";
import { availablePort } from "./available-port.ts";

function object(value: unknown): Record<string, unknown> {
  const result = asRecord(value);
  assert.ok(result);
  return result;
}
function string(value: unknown): string {
  assert.equal(typeof value, "string");
  return value as string;
}
function array(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  return value.map(object);
}

export async function runPlatformKerberos(t: TestContext) {
  const { context } = boundedTeardown(t, { label: "Platform Kerberos proof cleanup" });
  const selection = {
    kubeconfigPath: process.env.OCC_TEST_KUBERNETES_KUBECONFIG,
    kubernetesContext: process.env.OCC_TEST_KUBERNETES_CONTEXT,
  };
  await validateExplicitK3dLoopbackContext(selection);
  assert.ok(selection.kubeconfigPath && selection.kubernetesContext);
  const controller = process.env.OCC_TEST_PRODUCTION_CONTROLLER_IMAGE!;
  const runtime = process.env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE!;
  const harness = process.env.OCC_TEST_KUBERNETES_AGENT_IMAGE!;
  const companion = process.env.OCC_TEST_PLATFORM_COMPANION_IMAGE!;
  const realm = process.env.OCC_TEST_PLATFORM_REALM_IMAGE!;
  const profile = process.env.OCC_TEST_KUBERNETES_CODEX_SECCOMP_PROFILE!;
  const modelKey = process.env.OPENAI_API_KEY!;
  for (const image of [controller, runtime, harness, companion, realm]) {
    assert.match(image, /^\S+@sha256:[a-f0-9]{64}$/);
  }
  assert.ok(profile && modelKey);
  const suffix = randomBytes(5).toString("hex");
  const namespace = `oce-platform-${suffix}`;
  const release = `platform-${suffix}`;
  const gatewayClass = `platform-proof-${suffix}`;
  const gatewayName = `${release}-agent-gateways`;
  const envoyNamespace = "envoy-gateway-system";
  const hash = createHash("sha256")
    .update(`${namespace}/${gatewayName}`)
    .digest("hex")
    .slice(0, 12);
  const routing = {
    gatewayName,
    gatewayNamespace: namespace,
    envoyNamespace,
    hostname: `occ-gateway-${hash}.${envoyNamespace}.svc`,
  };
  const realmNamespace = `realm-${suffix}`;
  const installationSecretNamespace = `oce-installation-secrets-${createHash("sha256").update(`${namespace}/${release}`).digest("hex").slice(0, 15)}`;
  const directory = await mkdtemp(join(tmpdir(), "oce-kerberos-"));
  const secrets = [modelKey];
  const secret = () => {
    const value = randomBytes(32).toString("hex");
    secrets.push(value);
    return value;
  };
  const redact = (value: unknown) =>
    secrets.reduce((text, item) => text.replaceAll(item, "[REDACTED]"), String(value));
  const run: FixtureRun = (command, args, options = {}) =>
    runFixtureCommand(
      command,
      args,
      { ...options, protectedInput: options.input !== undefined },
      redact,
      true,
    );
  const kube = createKubernetesClient({ selection });
  const { kubectl, resource, waitFor } = kube;
  const apply = (value: unknown) =>
    run("kubectl", kube.kubectlArguments(["apply", "-f", "-"]), { input: JSON.stringify(value) });
  const cleanupState: { tenants: string[] } = { tenants: [] };
  context.after(() => rm(directory, { recursive: true, force: true }));
  await kubectl("create", "namespace", namespace);
  context.after(async () => {
    for (const name of [release, `${release}-postgres`]) {
      await run("helm", [
        "uninstall",
        name,
        "--ignore-not-found",
        "--namespace",
        namespace,
        "--kubeconfig",
        selection.kubeconfigPath!,
        "--kube-context",
        selection.kubernetesContext!,
      ]);
    }
    for (const name of [
      ...cleanupState.tenants,
      namespace,
      installationSecretNamespace,
      realmNamespace,
    ]) {
      if (name) {
        await kubectl(
          "delete",
          "namespace",
          name,
          "--ignore-not-found=true",
          "--wait=true",
          "--timeout=120s",
        );
      }
    }
  });
  await run("kubectl", kube.kubectlArguments(["create", "-f", "-"]), {
    input: JSON.stringify({
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "GatewayClass",
      metadata: { name: gatewayClass },
      spec: { controllerName: "gateway.envoyproxy.io/gatewayclass-controller" },
    }),
  });
  context.after(() =>
    kubectl("delete", "gatewayclass", gatewayClass, "--wait=false", "--ignore-not-found=true"),
  );
  await waitFor("Envoy GatewayClass acceptance", async () => {
    const status = asRecord(object(await resource("gatewayclass", gatewayClass)).status);
    return array(status?.conditions ?? []).some(
      (v) => v.type === "Accepted" && v.status === "True",
    );
  });
  const nodes = array(object(JSON.parse(await kubectl("get", "nodes", "-o", "json"))).items);
  const podCidrs = nodes.map((node) => string(object(node.spec).podCIDR));
  await apply({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { namespace, name: "platform-routing" },
    stringData: { occ: secret() },
  });
  await kubectl("create", "namespace", realmNamespace);
  // A real MIT KDC and a GSS acceptor share this disposable Pod. Only the client
  // keytab crosses the operator boundary into an OCC Namespace Secret.
  await apply({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "realm", namespace: realmNamespace },
    spec: {
      automountServiceAccountToken: false,
      terminationGracePeriodSeconds: 1,
      containers: [
        {
          name: "realm",
          image: realm,
          imagePullPolicy: "IfNotPresent",
          env: [{ name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } }],
          readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 1 },
          volumeMounts: [{ name: "realm", mountPath: "/run/realm" }],
        },
      ],
      volumes: [{ name: "realm", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } }],
    },
  });
  await kubectl(
    "wait",
    "pod/realm",
    "-n",
    realmNamespace,
    "--for=condition=Ready",
    "--timeout=90s",
  );
  const address = string(
    object(object(await resource("pod", "realm", realmNamespace)).status).podIP,
  );
  const keytab = (
    await kubectl(
      "-n",
      realmNamespace,
      "exec",
      "realm",
      "--",
      "base64",
      "-w0",
      "/run/realm/agent.keytab",
    )
  ).trim();
  assert.ok(keytab.length > 50);
  secrets.push(keytab);
  const keytabSha256 = createHash("sha256").update(Buffer.from(keytab, "base64")).digest("hex");
  const key = secret();
  const writeApprovals = async (bindings: readonly Record<string, string>[]) => {
    const mac = createHmac("sha256", key).update(JSON.stringify(bindings)).digest("hex");
    await apply({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { namespace, name: "platform-operator" },
      stringData: { "signing-key": key, "approvals.json": JSON.stringify({ bindings, mac }) },
    });
  };
  await writeApprovals([]);
  const configuration = createKubernetesInstallationConfiguration({
    authentication: { mode: "inCluster" },
    platformNamespace: namespace,
    gatewayImage: runtime,
    codexImage: harness,
    codexSeccompProfile: profile,
    cluster: `proof-${suffix}`,
  });
  Object.assign(configuration.drivers, {
    platform: [
      {
        id: "tickets",
        implementation: "kerberos",
        configuration: {
          realm: "EXAMPLE.TEST",
          kdc: address,
          serviceAddress: address,
          servicePort: 8080,
          companionImage: companion,
          signingKeyPath: "/etc/openclaw/platform/signing-key",
          approvalsPath: "/etc/openclaw/platform/approvals.json",
        },
      },
    ],
  });
  const { gatewayClients: _clients, ...network } =
    configuration.drivers.compute.configuration.network;
  Object.assign(configuration.drivers.compute.configuration, {
    gatewayRouting: routing,
    network: {
      ...network,
      gatewayTrustedProxyCidrs: podCidrs,
      pluginStatusProxySourceCidrs:
        process.env.OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS!.split(","),
    },
  });
  // Use the supported HTTPS Responses transport to the official provider. Gateway
  // traffic still uses the authenticated Codex app-server WebSocket.
  Object.assign(configuration.drivers.compute.configuration.runtime, {
    modelProvider: { protocol: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  });
  configuration.drivers.compute.configuration.resources.gateway.limits.memory = "4Gi";
  const httpsPort = await availablePort();
  const controlPlane = await installProductionHelmControlPlane({
    selection: {
      kubeconfigPath: selection.kubeconfigPath,
      kubernetesContext: selection.kubernetesContext,
    },
    images: {
      controller,
      postgres: process.env.OCC_TEST_PRODUCTION_POSTGRES_IMAGE ?? postgresImage,
    },
    namespace,
    release,
    directory,
    suffix,
    configuration,
    authBaseURL: `https://console.oce.localhost:${httpsPort}`,
    agentNativeAdminDomain: "agents.oce.localhost",
    installationName: `Kerberos proof ${suffix}`,
    databaseName: `openclaw_k8s_${suffix}`,
    bootstrapCredentials: "existing",
    apiClients: [{ namespace, podLabels: { app: "platform-operator" } }],
    platformSecretName: "platform-operator",
    gatewayRouting: {
      enabled: true,
      gatewayClassName: gatewayClass,
      gatewayName,
      envoyNamespace,
      apiKeySecretName: "platform-routing",
    },
    run,
    kubernetes: kube,
    createSecretValue: secret,
    record: () => {},
  });
  assert.ok(controlPlane.serviceKey);
  secrets.push(controlPlane.serviceKey);
  const forwards = createRealKubernetesFixture({
    kubeconfigPath: selection.kubeconfigPath,
    kubernetesContext: selection.kubernetesContext,
    gatewayImage: runtime,
    codexImage: harness,
    databaseUrl: process.env.OCC_TEST_DATABASE_URL,
  });
  // The chart binds OCC to its Pod IP. Use its permitted HTTPS ingress peer,
  // Forward only the operator TLS port.
  const keyPath = join(directory, "operator.key");
  const certPath = join(directory, "operator.crt");
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const operatorKey = await readFile(keyPath, "utf8");
  const operatorCert = await readFile(certPath, "utf8");
  secrets.push(operatorKey);
  await apply({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "operator-tls", namespace },
    stringData: { "tls.key": operatorKey, "tls.crt": operatorCert },
  });
  await apply({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "operator-code", namespace },
    data: await productionTuiProxyData(),
  });
  await apply({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "operator", namespace, labels: { app: "platform-operator" } },
    spec: {
      automountServiceAccountToken: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "operator",
          image: runtime,
          command: productionTuiProxyCommand,
          securityContext: {
            readOnlyRootFilesystem: true,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "50m", memory: "64Mi" },
            limits: { cpu: "500m", memory: "256Mi" },
          },
          env: [
            { name: "TLS_CERT_FILE", value: "/tls/tls.crt" },
            { name: "TLS_KEY_FILE", value: "/tls/tls.key" },
            {
              name: "TARGET_URL",
              value: `http://openclaw-enterprise-api.${namespace}.svc.cluster.local:8080`,
            },
          ],
          volumeMounts: [
            { name: "code", mountPath: "/code", readOnly: true },
            { name: "tls", mountPath: "/tls", readOnly: true },
          ],
          readinessProbe: { tcpSocket: { port: 8443 }, periodSeconds: 2 },
        },
      ],
      volumes: [
        { name: "code", configMap: { name: "operator-code" } },
        { name: "tls", secret: { secretName: "operator-tls" } },
      ],
    },
  });
  await kubectl(
    "wait",
    "pod/operator",
    "--namespace",
    namespace,
    "--for=condition=Ready",
    "--timeout=120s",
  );
  const apiForward = await forwards.startPortForwardTarget(
    namespace,
    "pod/operator",
    `${httpsPort}:8443`,
  );
  context.after(() => apiForward.stop());
  const externalRequest = createProductionTuiRequest({
    baseURL: `https://localhost:${httpsPort}`,
    ca: operatorCert,
    serviceKey: () => controlPlane.serviceKey,
    secrets,
  });
  // Pod readiness precedes endpoint and CNI propagation. Retry only this
  // read, through the actual operator ingress, before issuing any mutation.
  await waitFor("the operator's permitted API ingress", async () => {
    try {
      return (
        (await externalRequest("GET", "/healthz", undefined, { authenticated: false })).status ===
        200
      );
    } catch (error) {
      if (
        error instanceof ProductionTuiRequestError &&
        (error.status === 502 || error.status === undefined)
      ) {
        return false;
      }
      throw error;
    }
  });
  const request = async (method: string, path: string, body?: unknown) => {
    try {
      const response = await externalRequest(method, path, body);
      return {
        status: response.status,
        body: response.status === 204 ? {} : object(response.body),
      };
    } catch (error) {
      // Diagnose this real ingress before teardown, without request bodies,
      // authentication headers or Secret resources.
      const probe = await kubectl(
        "exec",
        "operator",
        "--namespace",
        namespace,
        "--",
        "node",
        "-e",
        "const r=require('http').get(process.argv[1],s=>{console.log(JSON.stringify({status:s.statusCode}));s.resume()});r.setTimeout(3000,()=>r.destroy());r.on('error',e=>console.log(JSON.stringify({code:e.code})))",
        `http://openclaw-enterprise-api.${namespace}.svc.cluster.local:8080/healthz`,
      );
      t.diagnostic(`Operator ingress diagnostic: ${probe.trim()}`);
      t.diagnostic(
        JSON.stringify(
          object(await resource("networkpolicy", "openclaw-enterprise-api-ingress", namespace))
            .spec,
        ),
      );
      throw error;
    }
  };
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const result = await request(method, path, body);
    assert.equal(
      result.status,
      expected,
      `${method} ${path}: ${String(asRecord(result.body.error)?.code)} ${redact(asRecord(result.body.error)?.message)}`,
    );
    return object(result.body.data);
  };
  assert.equal((await request("GET", "/installation")).status, 200);
  const space = await api("POST", "/namespaces", { name: `platform-${suffix}` }, 201);
  const namespaceId = string(space.id);
  const tenant = kubernetesNamespaceName(namespaceId);
  cleanupState.tenants.push(tenant);
  await waitFor("the managed tenant Namespace", async () => {
    const spaces = array(
      object(
        JSON.parse(
          await kubectl(
            "get",
            "namespaces",
            "-l",
            `openclaw.dev/namespace=${namespaceId}`,
            "-o",
            "json",
          ),
        ),
      ).items,
    );
    return spaces.some((space) => object(space.metadata).name === tenant);
  });
  // Use the chart's actual roles and accounts, bound only in this tenant.
  for (const [role, account] of [
    ["worker", "worker"],
    ["configuration", "api"],
    ["api", "api"],
  ]) {
    await apply({
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: `proof-${role}`, namespace: tenant },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: `${release}-openclaw-tenant-${role}`,
      },
      subjects: [{ kind: "ServiceAccount", name: `openclaw-enterprise-${account}`, namespace }],
    });
  }
  await waitFor(
    "the API Namespace to become ready",
    async () => (await api("GET", `/namespaces/${namespaceId}`)).status === "ready",
  );
  const saveSecret = (name: string, value: string) =>
    api("POST", `/namespaces/${namespaceId}/secrets`, { name, value }, 201);
  const model = await saveSecret("model", modelKey);
  const keytabSecret = await saveSecret("keytab", keytab);
  const base = `/namespaces/${namespaceId}`;
  const values = createNativeTopologyConfiguration(
    "codex",
    process.env.OCC_TEST_OPENAI_MODEL!,
    undefined,
    {
      gatewayAuth: {
        auth: {
          mode: "trusted-proxy",
          identityScopes: { "occ-workspace-files": ["operator.admin"] },
          trustedProxy: { userHeader: "x-occ-identity", allowUsers: ["occ-workspace-files"] },
          password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
        },
        allowRealIpFallback: true,
        trustedProxies: podCidrs,
      },
    },
  );
  const saved = await api("POST", `${base}/configurations`, { kind: "agent", values }, 201);
  const draft = {
    configurationId: saved.id,
    executionMode: "dedicated",
    harnessAuth: { method: "api_key", source: model.ref },
  };
  const agent = await api("POST", `${base}/agents`, { ...draft, name: "ticket-client" }, 201);
  const agentId = string(agent.id);
  const path = `${base}/agents/${agentId}`;
  const other = await api("POST", `${base}/agents`, { ...draft, name: "unselected" }, 201);
  const otherPath = `${base}/agents/${string(other.id)}`;
  assert.equal(other.platformDrivers, undefined);
  const rejected = await request("PATCH", path, { platformDrivers: ["missing"] });
  assert.ok(rejected.status && rejected.status >= 400 && rejected.status < 500);
  const embedded = await request("PATCH", path, {
    executionMode: "embedded",
    platformDrivers: ["tickets"],
  });
  assert.ok(embedded.status && embedded.status >= 400 && embedded.status < 500);
  await api("PATCH", path, { platformDrivers: ["tickets"] });
  // The installation operator owns the keytab. The Agent gets no Secret operate grant.
  const approved = {
    namespaceId,
    agentId,
    principal: "agent@EXAMPLE.TEST",
    secretId: string(keytabSecret.id),
    keytabSha256,
  };
  await api("POST", `${path}/runtime-credentials`, {});
  const unapproved = await request("POST", `${path}/deploy`);
  assert.ok(
    unapproved.status && unapproved.status >= 400 && unapproved.status < 500,
    "an unsigned Agent cannot deploy",
  );
  const approvedBindings = [approved];
  let projection = 0;
  const projectApproval = async (allowed: boolean) => {
    await writeApprovals(allowed ? approvedBindings : []);
    await kubectl(
      "-n",
      namespace,
      "annotate",
      "pods",
      "-l",
      `app.kubernetes.io/instance=${release}`,
      `proof.openclaw.dev/approval-refresh=${++projection}`,
      "--overwrite",
    );
    // Kubelet refreshes projected operator files asynchronously. Wait for both
    // controller processes to observe the new approval before admitting a revision.
    for (const component of ["api", "worker"]) {
      await waitFor(
        "operator approval projection",
        async () => {
          const result = await kubectl(
            "-n",
            namespace,
            "exec",
            `deployment/openclaw-enterprise-${component}`,
            "--",
            "node",
            "-e",
            "const f=require('node:fs');console.log(JSON.parse(f.readFileSync('/etc/openclaw/platform/approvals.json','utf8')).bindings.length)",
          );
          return result.trim() === String(allowed ? approvedBindings.length : 0);
        },
        150000,
      );
    }
  };
  await projectApproval(true);
  await api("PATCH", otherPath, { platformDrivers: ["tickets"] });
  await api("POST", `${otherPath}/runtime-credentials`, {});
  const wrongAgent = await request("POST", `${otherPath}/deploy`);
  assert.ok(wrongAgent.status && wrongAgent.status >= 400 && wrongAgent.status < 500);
  await api("PATCH", otherPath, { platformDrivers: [] });
  const pauseKdc = (action: "STOP" | "CONT") =>
    kubectl(
      "-n",
      realmNamespace,
      "exec",
      "realm",
      "--",
      "sh",
      "-ec",
      `kill -${action} "$(cat /run/realm/kdc.pid)"`,
    );
  // A running companion is insufficient. Until the KDC is available the
  // supervisor must withhold the real Codex launcher and the credential cache.
  await pauseKdc("STOP");
  const pending = await api("POST", `${path}/deploy`, undefined, 202);
  let revisionId = string(pending.id);
  const pods = async (role: string) =>
    array(
      object(
        JSON.parse(
          await kubectl(
            "-n",
            tenant,
            "get",
            "pods",
            "-l",
            `openclaw.dev/agent=${agentId},openclaw.dev/workload-role=${role}`,
            "-o",
            "json",
          ),
        ),
      ).items,
    );
  const getPod = async (role: string) => {
    const found = (await pods(role)).find((entry) => !object(entry.metadata).deletionTimestamp);
    assert.ok(found);
    return found;
  };
  const exec = async (role: string, container: string, ...command: string[]) => {
    const pod = await getPod(role);
    return kubectl(
      "-n",
      tenant,
      "exec",
      string(object(pod.metadata).name),
      "-c",
      container,
      "--",
      ...command,
    );
  };
  await waitFor(
    "dedicated Harness and ticket companion",
    async () => {
      const state = await api("GET", `${path}/deployments/${revisionId}`);
      assert.notEqual(state.status, "failed", String(asRecord(state.error)?.code));
      const list = await pods("agent");
      return list.some((p) =>
        array(object(p.status).containerStatuses ?? []).some(
          (c) => c.name === "platform-tickets" && c.ready,
        ),
      );
    },
    240000,
  );
  // Withdraw the signed binding while the first revision waits for its ticket.
  // Reapproval permits a new revision without reviving the withdrawn workload.
  const blockedRevisionId = revisionId;
  await projectApproval(false);
  const withdrawalStart = Date.now();
  await waitFor(
    "withdrawn candidate termination",
    async () => (await pods("agent")).length === 0,
    60000,
  );
  const elapsed = Date.now() - withdrawalStart;
  await waitFor(
    "controller settlement of the withdrawn candidate",
    async () => {
      const status = await api("GET", `${path}/deployments/${blockedRevisionId}`);
      return (
        status.status === "failed" &&
        asRecord(status.error)?.code === "PLATFORM_AUTHORITY_WITHDRAWN"
      );
    },
    90000,
  );
  t.diagnostic(
    `Revoked pending revision stopped within ${elapsed} ms of approval projection and its cleanup settled.`,
  );
  await projectApproval(true);
  const next = await api("POST", `${path}/deploy`, undefined, 202);
  revisionId = string(next.id);
  assert.notEqual(revisionId, blockedRevisionId);
  await waitFor(
    "new Harness after reauthorization",
    async () =>
      (await pods("agent")).some(
        (p) =>
          object(object(p.metadata).labels)["openclaw.dev/revision"] === revisionId &&
          array(object(p.status).containerStatuses ?? []).some(
            (c) => c.name === "platform-tickets" && c.ready,
          ),
      ),
    120000,
  );
  const pod = await getPod("agent");
  const containers = array(object(pod.spec).containers);
  const main = containers.find((c) => c.name === "agent")!;
  const helper = containers.find((c) => c.name === "platform-tickets")!;
  const mountPaths = (container: Record<string, unknown>) =>
    array(container.volumeMounts ?? []).map((mount) => mount.mountPath);
  assert.ok(mountPaths(helper).includes("/run/oce-platform/tickets/input"));
  assert.ok(!mountPaths(main).includes("/run/oce-platform/tickets/input"));
  assert.ok(mountPaths(helper).includes("/run/oce-platform/tickets/private"));
  assert.ok(!mountPaths(main).includes("/run/oce-platform/tickets/private"));
  const sharedCacheMount = (container: Record<string, unknown>) =>
    array(container.volumeMounts).find(
      (mount) => mount.mountPath === "/run/oce-platform/tickets/cache",
    );
  const harnessCache = sharedCacheMount(main);
  assert.ok(harnessCache && harnessCache.readOnly === true);
  assert.equal(harnessCache.name, sharedCacheMount(helper)?.name);
  assert.ok(!mountPaths(helper).some((name) => String(name).includes("harness-secrets")));
  const blocked = await exec(
    "agent",
    "agent",
    "node",
    "-e",
    `
    const fs=require("node:fs");
    const children=fs.readdirSync("/proc").filter(x=>/^\\d+$/.test(x)).some(pid=>{
      try { return fs.readFileSync("/proc/"+pid+"/comm","utf8").trim()==="codex"; } catch {return false;}
    });
    if (children || fs.existsSync("/run/oce-platform/tickets/cache/tickets")) process.exit(1);
    console.log("held");
  `,
  );
  assert.equal(blocked.trim(), "held");
  await pauseKdc("CONT");
  const service = `http://${address}:8080/`;
  const requestTicket = () =>
    exec(
      "agent",
      "agent",
      "curl",
      "--silent",
      "--fail",
      "--max-time",
      "6",
      "--negotiate",
      "-u",
      ":",
      service,
    );
  await waitFor(
    "GSS service accepts a ticket from the actual Harness container",
    async () => {
      try {
        return /^[a-f0-9]{48}$/.test((await requestTicket()).trim());
      } catch {
        return false;
      }
    },
    80000,
  );
  const gateway = await getPod("gateway");
  assert.ok(
    array(object(gateway.spec).containers).every(
      (c) => !mountPaths(c).some((p) => String(p).startsWith("/run/oce-platform")),
    ),
  );
  const assertServiceOnly = async () => {
    // klist is available in the companion. Inspect the same file mounted read-only
    // in the Harness. Only return the principal names, never ticket material.
    const listed = await exec(
      "agent",
      "platform-tickets",
      "env",
      "LC_ALL=C",
      "klist",
      "-c",
      "FILE:/run/oce-platform/tickets/cache/tickets",
    );
    const principals = listed.split("\n").flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      return /^\d+\//.test(fields[0] ?? "") ? [fields[4]] : [];
    });
    assert.deepEqual(principals, [`HTTP/${address}@EXAMPLE.TEST`]);
    assert.ok(!listed.includes("krbtgt/"));
    const isolation = await exec(
      "agent",
      "agent",
      "sh",
      "-ec",
      "test ! -e /run/oce-platform/tickets/input && test ! -e /run/oce-platform/tickets/private && echo isolated",
    );
    assert.equal(isolation.trim(), "isolated");
  };
  await assertServiceOnly();
  // The Gateway never receives the special egress rule, even though the
  // Harness can reach this exact service port.
  const denied = await exec(
    "gateway",
    "gateway",
    "node",
    "-e",
    `
    const socket = require("node:net").connect(8080,process.argv[1]);
    socket.once("connect",()=>process.exit(1));
    socket.once("error",()=>console.log("denied"));
    socket.setTimeout(4000,()=>{socket.destroy();console.log("denied");});
  `,
    address,
  );
  assert.equal(denied.trim(), "denied");
  const allowed = await requestTicket();
  const receipts = async () =>
    kubectl("-n", realmNamespace, "exec", "realm", "--", "cat", "/run/realm/receipts");
  assert.ok((await receipts()).includes(`agent@EXAMPLE.TEST ${allowed.trim()}`));
  t.diagnostic(
    "Dedicated Harness authenticated to the GSS acceptor. Keytab and Gateway mount isolation passed.",
  );
  await waitFor(
    "renewal of the real Kerberos ticket",
    async () => {
      const current = await api("GET", `${path}/deployments/${revisionId}`);
      if (current.status === "failed") {
        const code = String(asRecord(current.error)?.code);
        throw new Error(`Harness failed before renewal (${code}).`);
      }
      const logs = await kubectl(
        "-n",
        tenant,
        "logs",
        string(object(pod.metadata).name),
        "-c",
        "platform-tickets",
      );
      return logs.split("\n").includes("renewed");
    },
    90000,
  );
  await assertServiceOnly();
  // Erase only the disposable ticket cache. The companion must acquire another
  // ticket through the KDC before it can authenticate again.
  await exec("agent", "platform-tickets", "rm", "-f", "/run/oce-platform/tickets/cache/tickets");
  await waitFor(
    "ticket reacquisition",
    async () => {
      const logs = await kubectl(
        "-n",
        tenant,
        "logs",
        string(object(pod.metadata).name),
        "-c",
        "platform-tickets",
      );
      return logs.split("\n").filter((line) => line === "acquired").length >= 2;
    },
    30000,
  );
  assert.match(await requestTicket(), /^[a-f0-9]{48}$/);
  await assertServiceOnly();
  t.diagnostic(
    "Renewal and reacquisition exported only the approved HTTP ticket. No TGT or private mount was exposed.",
  );
  let turnError: unknown;
  try {
    await waitFor(
      "Codex deployment",
      async () => {
        const state = await api("GET", `${path}/deployments/${revisionId}`);
        assert.notEqual(state.status, "failed", String(asRecord(state.error)?.code));
        const log = await kubectl(
          "-n",
          tenant,
          "logs",
          string(object((await getPod("agent")).metadata).name),
          "-c",
          "agent",
          "--tail=60",
        );
        // Only retain the bounded error vocabulary from the production startup probe.
        const failed = log.split("\n").flatMap((line) => {
          try {
            const item = asRecord(JSON.parse(line));
            return item?.event === "codex.model_probe" && item.code === "MODEL_PROBE_FAILED"
              ? [asRecord(item.cause)?.detail]
              : [];
          } catch {
            return [];
          }
        });
        if (failed.includes("rate_limit")) {
          throw new Error("Production Codex model probe blocked by provider rate limit or quota.");
        }
        // The first model turn needs both containers and a serving Gateway.
        const running = await getPod("agent");
        const current = array(object(running.status).containerStatuses ?? []);
        return (
          state.status === "succeeded" &&
          current.length === 2 &&
          current.every((container) => container.ready === true)
        );
      },
      150000,
    );
    const before = await receipts();
    const response = await externalRequest(
      "POST",
      `/agents/${agentId}/chat`,
      {
        messages: [
          {
            role: "user",
            content: `Use your command execution tool to run curl --silent --fail --negotiate -u : ${service}. Return only the service nonce. Do not print credentials or environment variables.`,
          },
        ],
        stream: false,
      },
      { signal: AbortSignal.timeout(150000) },
    );
    if (response.status !== 200) {
      // Native chat can return only "internal error". Inspect the run-owned Gateway
      // for the specific sandbox failure without retaining arbitrary logs or turns.
      const logs = await kubectl(
        "-n",
        tenant,
        "logs",
        string(object((await getPod("gateway")).metadata).name),
        "-c",
        "gateway",
        "--tail=100",
      );
      if (
        logs.includes("thread/start: error creating thread") &&
        logs.includes("bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted")
      ) {
        throw new Error(
          "Production Codex tool turn blocked by bubblewrap loopback setup (RTM_NEWADDR denied).",
        );
      }
      throw new Error(`Production Codex chat failed with HTTP ${response.status}.`);
    }
    const nonce = string(object(array(object(response.body).choices)[0]!.message).content).trim();
    assert.ok(
      /^[a-f0-9]{48}$/.test(nonce),
      "The native turn did not return a service-issued nonce.",
    );
    assert.ok(
      !before.includes(nonce) && (await receipts()).includes(`agent@EXAMPLE.TEST ${nonce}`),
    );
    t.diagnostic("Production Codex tool turn returned a new nonce authenticated by the service.");
  } catch (error) {
    turnError = error;
  }
  const restarts = async () =>
    Number(
      array(object((await getPod("agent")).status).containerStatuses).find(
        (c) => c.name === "agent",
      )?.restartCount,
    );
  const initialRestarts = await restarts();
  // A failed acquisition must stop the running Harness. Suspend only the disposable KDC,
  // then remove the cache so that acquisition must contact it.
  await pauseKdc("STOP");
  await exec("agent", "platform-tickets", "rm", "-f", "/run/oce-platform/tickets/cache/tickets");
  try {
    await waitFor(
      "continuous execution condition to terminate the Harness",
      async () => (await restarts()) > initialRestarts,
      35000,
    );
  } finally {
    await pauseKdc("CONT");
  }
  await waitFor(
    "Harness recovers after the KDC resumes",
    async () => {
      try {
        return /^[a-f0-9]{48}$/.test((await requestTicket()).trim());
      } catch {
        return false;
      }
    },
    60000,
  );
  await assertServiceOnly();
  t.diagnostic(
    "Missing initial tickets blocked startup. Stale conditions terminated the Harness and live tickets restored access.",
  );
  // Revocation must still stop this revision after the worker loses its original process.
  await kubectl("-n", namespace, "rollout", "restart", "deployment/openclaw-enterprise-worker");
  await kubectl(
    "-n",
    namespace,
    "rollout",
    "status",
    "deployment/openclaw-enterprise-worker",
    "--timeout=120s",
  );
  await projectApproval(false);
  const start = Date.now();
  await waitFor(
    "the withdrawn Harness to stop",
    async () => (await pods("agent")).length === 0,
    60000,
  );
  const latency = Date.now() - start;
  assert.ok(latency <= 60000);
  await waitFor(
    "revision-owned Platform cleanup",
    async () => {
      for (const kind of ["secrets", "networkpolicies"]) {
        const resources = array(
          object(
            JSON.parse(
              await kubectl(
                "-n",
                tenant,
                "get",
                kind,
                "-l",
                `openclaw.dev/revision=${revisionId}`,
                "-o",
                "json",
              ),
            ),
          ).items,
        );
        if (resources.some((item) => string(object(item.metadata).name).startsWith("platform-"))) {
          return false;
        }
      }
      return true;
    },
    120000,
  );
  assert.equal((await api("GET", otherPath)).id, other.id);
  t.diagnostic(
    `Worker restart, withdrawal and revision cleanup passed. Harness removal took at most ${latency} ms after approval projection.`,
  );
  if (turnError) {
    throw turnError;
  }

  // A second real tenant establishes Installation-wide scope. Bind only the
  // chart's existing roles; the source keytabs remain operator-owned Secrets.
  const secondSpace = await api("POST", "/namespaces", { name: `platform-second-${suffix}` }, 201);
  const secondId = string(secondSpace.id);
  const secondTenant = kubernetesNamespaceName(secondId);
  cleanupState.tenants.push(secondTenant);
  await waitFor("second backing Namespace", async () => {
    try {
      return Boolean(await resource("namespace", secondTenant));
    } catch {
      return false;
    }
  });
  const bindSecondWorker = () =>
    apply({
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: "proof-worker", namespace: secondTenant },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: `${release}-openclaw-tenant-worker`,
      },
      subjects: [{ kind: "ServiceAccount", name: "openclaw-enterprise-worker", namespace }],
    });
  await bindSecondWorker();
  for (const role of ["api", "configuration"]) {
    await apply({
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: `proof-${role}`, namespace: secondTenant },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: `${release}-openclaw-tenant-${role}`,
      },
      subjects: [{ kind: "ServiceAccount", name: "openclaw-enterprise-api", namespace }],
    });
  }
  await waitFor(
    "second Namespace readiness",
    async () => (await api("GET", `/namespaces/${secondId}`)).status === "ready",
  );
  const secondBase = `/namespaces/${secondId}`;
  const secondModel = await api(
    "POST",
    `${secondBase}/secrets`,
    { name: "model", value: modelKey },
    201,
  );
  const secondKeytab = await api(
    "POST",
    `${secondBase}/secrets`,
    { name: "keytab", value: keytab },
    201,
  );
  const secondConfiguration = await api(
    "POST",
    `${secondBase}/configurations`,
    { kind: "agent", values },
    201,
  );
  const secondAgent = await api(
    "POST",
    `${secondBase}/agents`,
    {
      name: "second-ticket-client",
      configurationId: secondConfiguration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "api_key", source: secondModel.ref },
      platformDrivers: ["tickets"],
    },
    201,
  );
  const secondPath = `${secondBase}/agents/${string(secondAgent.id)}`;
  approvedBindings.push({
    ...approved,
    namespaceId: secondId,
    agentId: string(secondAgent.id),
    secretId: string(secondKeytab.id),
  });
  await projectApproval(true);
  // The first and unrelated Agents already have runtime credentials. The first has historical revisions.
  await api("POST", `${secondPath}/runtime-credentials`, {});
  for (const target of [path, secondPath, otherPath]) {
    const deployment = await api("POST", `${target}/deploy`, undefined, 202);
    await waitFor(
      "serving workload before uninstall",
      async () => {
        const result = await api("GET", `${target}/deployments/${string(deployment.id)}`);
        assert.notEqual(result.status, "failed", String(asRecord(result.error)?.code));
        return result.status === "succeeded";
      },
      180000,
    );
  }
  const harnessPods = async (targetTenant: string, targetAgent: string) =>
    array(
      object(
        JSON.parse(
          await kubectl(
            "-n",
            targetTenant,
            "get",
            "pods",
            "-l",
            `openclaw.dev/agent=${targetAgent},openclaw.dev/workload-role=agent`,
            "-o",
            "json",
          ),
        ),
      ).items,
    );
  const runningHarness = async (targetTenant: string, targetAgent: string) => {
    const live = (await harnessPods(targetTenant, targetAgent)).filter(
      (pod) => !object(pod.metadata).deletionTimestamp && object(pod.status).phase === "Running",
    );
    assert.equal(live.length, 1, "expected one running Harness before uninstall");
    return live[0]!;
  };
  const selected = [
    { targetTenant: tenant, targetAgent: agentId },
    { targetTenant: secondTenant, targetAgent: string(secondAgent.id) },
  ];
  // Prove the selectors find both live companions before relying on an empty result.
  for (const { targetTenant, targetAgent } of selected) {
    const pod = await runningHarness(targetTenant, targetAgent);
    assert.ok(
      array(object(pod.spec).containers).some((container) => container.name === "platform-tickets"),
    );
  }
  const unrelatedUid = string(
    object((await runningHarness(tenant, string(other.id))).metadata).uid,
  );
  const unrelatedRevision = (await api("GET", otherPath)).activeRevisionId;
  assert.ok(unrelatedRevision);
  // Remove only this run's worker binding. A real Kubernetes authorization
  // failure must leave cleanup pending and must survive worker restart.
  await kubectl("-n", secondTenant, "delete", "rolebinding", "proof-worker");
  const race = await Promise.all([
    request("POST", "/platform-drivers/tickets/uninstall"),
    request("POST", `${path}/deploy`),
  ]);
  assert.equal(race[0]!.status, 202);
  // Admission can win before the uninstall record commits. A later admission
  // fails with the same hidden-resource response as other scope violations.
  if (race[1]!.status !== 202) {
    assert.equal(race[1]!.status, 404);
    assert.equal(asRecord(race[1]!.body.error)?.code, "NOT_FOUND");
  }
  await waitFor(
    "partial uninstall failure",
    async () => {
      const progress = await api("GET", "/platform-drivers/tickets");
      return (
        progress.state !== "uninstalled" &&
        array(progress.remainingRevisions).some((scope) => scope.namespaceId === secondId) &&
        Boolean(progress.failure)
      );
    },
    120000,
  );
  await kubectl("-n", namespace, "rollout", "restart", "deployment/openclaw-enterprise-worker");
  await kubectl(
    "-n",
    namespace,
    "rollout",
    "status",
    "deployment/openclaw-enterprise-worker",
    "--timeout=120s",
  );
  assert.notEqual((await api("GET", "/platform-drivers/tickets")).state, "uninstalled");
  await bindSecondWorker();
  await api("POST", "/platform-drivers/tickets/uninstall", undefined, 202);
  await waitFor(
    "uninstall completes after restoring worker access",
    async () => (await api("GET", "/platform-drivers/tickets")).state === "uninstalled",
    180000,
  );
  const completed = await api("POST", "/platform-drivers/tickets/uninstall");
  assert.equal(completed.state, "uninstalled");
  assert.deepEqual(completed.remainingRevisions, []);
  assert.deepEqual(completed.remainingNamespaces, []);
  const assertRuntimeRemoved = async () => {
    const survivingPod = await runningHarness(tenant, string(other.id));
    assert.equal(object(survivingPod.metadata).uid, unrelatedUid, "unrelated Harness was replaced");
    for (const { targetTenant, targetAgent } of selected) {
      assert.equal(
        (await harnessPods(targetTenant, targetAgent)).length,
        0,
        "selected Harness still exists",
      );
      for (const kind of ["secrets", "networkpolicies"]) {
        const items = array(
          object(JSON.parse(await kubectl("-n", targetTenant, "get", kind, "-o", "json"))).items,
        );
        assert.ok(
          !items.some((item) => String(object(item.metadata).name).startsWith("platform-")),
          "uninstall must remove companion Pods, projected keytabs, and lease Secrets",
        );
      }
    }
  };
  await assertRuntimeRemoved();
  assert.equal(
    (await api("GET", `${base}/secrets/${string(keytabSecret.id)}`)).id,
    keytabSecret.id,
  );
  assert.equal(
    (await api("GET", `${secondBase}/secrets/${string(secondKeytab.id)}`)).id,
    secondKeytab.id,
  );
  assert.equal((await api("GET", otherPath)).activeRevisionId, unrelatedRevision);
  // Static configuration is unchanged. Restart both processes and prove the
  // completed record still blocks admission instead of re-enabling the Driver.
  for (const component of ["api", "worker"]) {
    await kubectl(
      "-n",
      namespace,
      "rollout",
      "restart",
      `deployment/openclaw-enterprise-${component}`,
    );
    await kubectl(
      "-n",
      namespace,
      "rollout",
      "status",
      `deployment/openclaw-enterprise-${component}`,
      "--timeout=120s",
    );
  }
  await assertRuntimeRemoved();
  const repeated = await api("POST", "/platform-drivers/tickets/uninstall");
  assert.equal(repeated.requestedAt, completed.requestedAt);
  const refused = await request("POST", `${path}/deploy`);
  assert.equal(refused.status, 404);
  assert.equal(asRecord(refused.body.error)?.code, "NOT_FOUND");
  assert.equal((await api("GET", path)).id, agentId);
  t.diagnostic(
    "Two-Namespace uninstall, racing admission, RBAC cleanup retry, restart, repeated completion, source preservation, and unrelated workload checks passed.",
  );
}
