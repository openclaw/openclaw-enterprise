import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Browser } from "playwright";
import { asRecord } from "../../packages/utils/src/index.ts";
import { run as runCommand } from "../fixtures/repository-credentials/process.ts";
import { certificateAuthority, signedLeaf } from "./certificates.ts";
import {
  createKubernetesClient,
  createRealKubernetesFixture,
  kubectlArguments,
  validateExplicitK3dLoopbackContext,
} from "./kubernetes-real.ts";

type CommandOptions = { timeout?: number; input?: string };
type PortForward = { url: unknown; stop: () => Promise<void> };
type HttpResult = { status: number; text: string | undefined };
type PrometheusSample = { value: [unknown, string | number]; metric: { source: string } };
type LokiStream = { values: [unknown, string][] };

const severityNumbers: Readonly<Record<string, number>> = {
  INFO: 9,
  WARN: 13,
  ERROR: 17,
  FATAL: 21,
};

export type DemoLogOptions = {
  service?: string | undefined;
  severity?: string | undefined;
  attributes?: Record<string, string | number>;
};

function readArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `Expected ${label} array`);
  return value;
}

function readEndpoint(value: unknown): { ip: string; port: number } {
  const endpoint = asRecord(readArray(asRecord(value)?.subsets, "Kubernetes Endpoint subsets")[0]);
  const ip = asRecord(readArray(endpoint?.addresses, "Kubernetes Endpoint addresses")[0])?.ip;
  const port = asRecord(readArray(endpoint?.ports, "Kubernetes Endpoint ports")[0])?.port;
  assert.ok(typeof ip === "string", "Expected Kubernetes Endpoint IP");
  assert.ok(typeof port === "number", "Expected Kubernetes Endpoint port");
  return { ip, port };
}

function readPrometheusSample(row: unknown): PrometheusSample {
  const sample = asRecord(row);
  const [timestamp, value] = readArray(sample?.value, "Prometheus sample");
  const source = asRecord(sample?.metric)?.source;
  assert.ok(typeof value === "string" || typeof value === "number", "Expected Prometheus value");
  assert.ok(typeof source === "string", "Expected Prometheus source label");
  return { value: [timestamp, value], metric: { source } };
}

function readLokiStream(row: unknown): LokiStream {
  const values = readArray(asRecord(row)?.values, "Loki stream values");
  return {
    values: values.map((entry): [unknown, string] => {
      const [timestamp, line] = readArray(entry, "Loki stream entry");
      assert.ok(typeof line === "string", "Expected Loki log line");
      return [timestamp, line];
    }),
  };
}

export async function installObservabilityDemo(t: TestContext) {
  const selection = {
    kubeconfigPath: process.env.OCC_TEST_KUBERNETES_KUBECONFIG,
    kubernetesContext: process.env.OCC_TEST_KUBERNETES_CONTEXT,
  };
  await validateExplicitK3dLoopbackContext(selection);
  const { kubeconfigPath, kubernetesContext } = selection;
  assert.ok(kubeconfigPath && kubernetesContext);
  function importedImage(variable: string): string {
    const image = process.env[variable] ?? "";
    assert.match(image, /^\S+@sha256:[a-f0-9]{64}$/, `${variable} must be imported`);
    return image;
  }
  const images = {
    node: importedImage("OCC_TEST_PRODUCTION_NODE_IMAGE"),
    prometheus: importedImage("OCC_TEST_OBSERVABILITY_PROMETHEUS_IMAGE"),
    grafana: importedImage("OCC_TEST_OBSERVABILITY_GRAFANA_IMAGE"),
    loki: importedImage("OCC_TEST_OBSERVABILITY_LOKI_IMAGE"),
    tempo: importedImage("OCC_TEST_OBSERVABILITY_TEMPO_IMAGE"),
    traceCollector: importedImage("OCC_TEST_OBSERVABILITY_COLLECTOR_IMAGE"),
  };
  const suffix = randomBytes(6).toString("hex");
  const sources = `demo-sources-${suffix}`;
  const secondarySources = `demo-other-${suffix}`;
  const monitoring = `demo-monitor-${suffix}`;
  const release = `demo-${suffix}`;
  const sourceRelease = `fixture-${suffix}`;
  const traceHost = `${release}-trace-collector.${monitoring}.svc`;
  const agentId = `fixture-agent-${suffix}`;
  const secondaryAgentId = `${agentId}-other`;
  const collectorName = `${release}-trace-collector`;
  const directory = await mkdtemp(join(tmpdir(), "oce-demo-smoke-"));
  const artifacts = join(process.env.RUNNER_TEMP ?? directory, "observability-demo");
  let browser: Browser | undefined;
  let forwarding: PortForward | undefined;
  const password = randomBytes(32).toString("hex");
  const authorization = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  const redact = (value: string | undefined) =>
    String(value).replaceAll(password, "[redacted]").replaceAll(authorization, "[redacted]");
  const run = async (command: "helm" | "kubectl", args: string[], options: CommandOptions = {}) => {
    const executable =
      { helm: process.env.OCC_HELM_BIN, kubectl: process.env.OCC_KUBECTL_BIN }[command] ?? command;
    const result = await runCommand(executable, args, {
      env: process.env,
      timeout: 180_000,
      ...options,
      allowFailure: true,
    });
    assert.equal(result.code, 0, redact(result.stderr));
    return result.stdout;
  };
  const kubectl = (...args: string[]) => run("kubectl", kubectlArguments(selection, args));
  const helm = (...args: string[]) =>
    run("helm", [...args, "--kubeconfig", kubeconfigPath, "--kube-context", kubernetesContext], {
      timeout: 330_000,
    });
  const kubernetes = createKubernetesClient({
    selection,
    kubectl,
    waitTimeoutMs: 120_000,
    waitIntervalMs: 1_000,
  });
  const apply = (object: object) =>
    run("kubectl", kubectlArguments(selection, ["apply", "-f", "-"]), {
      input: JSON.stringify(object),
    });
  // Register ownership before creating resources; cleanup is part of acceptance.
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of [() => browser?.close(), () => forwarding?.stop()]) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await helm(
        "uninstall",
        release,
        "-n",
        monitoring,
        "--ignore-not-found",
        "--wait",
        "--timeout",
        "120s",
      );
    } catch (error) {
      errors.push(error);
    }
    try {
      await kubectl(
        "delete",
        "clusterrolebinding,clusterrole",
        collectorName,
        "--ignore-not-found",
      );
    } catch (error) {
      errors.push(error);
    }
    try {
      await kubectl(
        "delete",
        "namespace",
        sources,
        secondarySources,
        monitoring,
        "--ignore-not-found",
        "--wait=true",
        "--timeout=120s",
      );
    } catch (error) {
      errors.push(error);
    }
    await rm(directory, { recursive: true, force: true });
    if (errors.length) {
      throw new AggregateError(errors, "Demo smoke cleanup failed");
    }
  });
  for (const name of [sources, secondarySources, monitoring]) {
    await apply({ apiVersion: "v1", kind: "Namespace", metadata: { name } });
  }
  // These are protocol fixtures, not OCC processes. They publish a dedicated
  // test metric under the chart's discovery labels, exercising its real RBAC,
  // Kubernetes discovery, NetworkPolicies, scraping, and Grafana data sources.
  for (const [component, namespace] of [
    ["api", sources],
    ["worker", sources],
    ["collector", sources],
    ["collector", secondarySources],
  ] as const) {
    const port = component === "collector" ? 8888 : 9464;
    await apply({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: component,
        namespace,
        labels: {
          "app.kubernetes.io/name": "openclaw-enterprise",
          "app.kubernetes.io/instance": sourceRelease,
          "app.kubernetes.io/component": component,
          ...(component === "collector"
            ? {
                "openclaw.dev/workload-role": "gateway",
                "openclaw.dev/trace-export": "enabled",
                "openclaw.dev/namespace": namespace,
                "openclaw.dev/agent": namespace === sources ? agentId : secondaryAgentId,
                "openclaw.dev/revision": `fixture-revision-${namespace}`,
              }
            : {}),
        },
      },
      spec: {
        automountServiceAccountToken: false,
        terminationGracePeriodSeconds: 1,
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: "source",
            image: images.node,
            securityContext: {
              readOnlyRootFilesystem: true,
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            command: [
              "node",
              "-e",
              `require('node:http').createServer((q,r)=>{r.setHeader('Content-Type','text/plain; version=0.0.4');r.end('# TYPE demo_smoke_value gauge\\ndemo_smoke_value{source="${component}"} 1\\n')}).listen(${port},'0.0.0.0')`,
            ],
            ports: [{ name: "metrics", containerPort: port }],
            readinessProbe: { httpGet: { path: "/metrics", port: "metrics" }, periodSeconds: 1 },
            resources: {
              requests: { cpu: "10m", memory: "32Mi" },
              limits: { cpu: "500m", memory: "128Mi" },
            },
          },
        ],
      },
    });
  }
  for (const namespace of [sources, secondarySources]) {
    await kubectl(
      "-n",
      namespace,
      "wait",
      "--for=condition=Ready",
      "pods",
      "--all",
      "--timeout=180s",
    );
  }
  await apply({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "grafana-admin", namespace: monitoring },
    stringData: { password },
  });
  const traceCa = await certificateAuthority(directory, {
    caName: "Observability demo trace fixture",
  });
  const receiver = await signedLeaf(directory, traceCa, {
    name: "trace-receiver",
    commonName: traceHost,
    subjectAltName: `DNS:${traceHost}`,
  });
  const traceRoot = await readFile(traceCa.caPath, "utf8");
  await apply({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "trace-receiver", namespace: monitoring },
    type: "kubernetes.io/tls",
    stringData: { "tls.crt": receiver.cert, "tls.key": receiver.key },
  });
  const endpoints: unknown = await kubernetes.resource("endpoints", "kubernetes", "default");
  const endpoint = readEndpoint(endpoints);
  const values = {
    images: {
      prometheus: images.prometheus,
      grafana: images.grafana,
      loki: images.loki,
      tempo: images.tempo,
      traceCollector: images.traceCollector,
    },
    occ: { namespace: sources, release: sourceRelease, metricsPort: 9464 },
    cluster: { cidrs: [`${endpoint.ip}/32`], port: endpoint.port },
    tracing: { enabled: true, gatewayNamespace: sources, tlsSecretName: "trace-receiver" },
    grafana: {
      adminSecretName: "grafana-admin",
      clients: [{ namespace: sources, podLabels: { "app.kubernetes.io/component": "collector" } }],
    },
  };
  const valuesFile = join(directory, "values.json");
  await writeFile(valuesFile, JSON.stringify(values), { mode: 0o600 });
  await helm(
    "upgrade",
    "--install",
    release,
    "deploy/helm/openclaw-observability-demo",
    "-n",
    monitoring,
    "-f",
    valuesFile,
    "--wait",
    "--timeout",
    "300s",
  );
  const request = async (
    url: string,
    options: RequestInit = {},
    ca?: string,
    sender = { name: "collector", namespace: sources },
  ): Promise<HttpResult> => {
    const stdout = await run(
      "kubectl",
      kubectlArguments(selection, [
        "-n",
        sender.namespace,
        "exec",
        "-i",
        sender.name,
        "--",
        "node",
        "--input-type=module",
        "-e",
        `
      import fs from 'node:fs';
      import tls from 'node:tls';
      const {url,options,ca}=JSON.parse(fs.readFileSync(0,'utf8'));
      if (ca) tls.setDefaultCACertificates([...tls.getCACertificates('default'), ca]);
      try { const r=await fetch(url,{...options,signal:AbortSignal.timeout(10000)}); console.log(JSON.stringify({status:r.status,text:await r.text()})); }
      catch { console.log(JSON.stringify({status:0})); }
    `,
      ]),
      { input: JSON.stringify({ url, options, ca }) },
    );
    const result = asRecord(JSON.parse(stdout));
    const status = result?.status;
    const text = result?.text;
    assert.ok(typeof status === "number", "Expected in-Pod HTTP status");
    assert.ok(text === undefined || typeof text === "string", "Expected in-Pod HTTP response text");
    return { status, text };
  };
  const grafana = (path: string) =>
    request(`http://${release}-grafana.${monitoring}.svc:3000${path}`, {
      headers: { authorization },
    });
  async function exportFixtureTrace(namespace = sources): Promise<string> {
    const traceId = randomBytes(16).toString("hex");
    const timestamp = BigInt(Date.now()) * 1_000_000n;
    const url = `https://${traceHost}:4318/v1/traces`;
    const options = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "openclaw.agent.id", value: { stringValue: "forged-agent" } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: randomBytes(8).toString("hex"),
                    name: "openclaw.run",
                    startTimeUnixNano: String(timestamp - 100_000_000n),
                    endTimeUnixNano: String(timestamp),
                    attributes: [
                      { key: "input.value", value: { stringValue: "trace-content-sentinel" } },
                    ],
                    status: { code: 2, message: "trace-error-sentinel" },
                  },
                ],
              },
            ],
          },
        ],
      }),
    };
    if (namespace === sources) {
      // Verify the denial before using the trace ID for the approved sender.
      const unrelated = await request(url, options, traceRoot, { name: "worker", namespace });
      assert.equal(unrelated.status, 0, "the receiver must deny a Pod without the Gateway labels");
    }
    // The replacement Collector can be Ready before the Service routes to it.
    // Wait for transport convergence and fail immediately on an HTTP rejection.
    await kubernetes.waitFor(
      `verified TLS delivery from ${namespace}`,
      async () => {
        const response = await request(url, options, traceRoot, { name: "collector", namespace });
        if (response.status === 0) {
          return false;
        }
        assert.equal(response.status, 200, `the fixture Gateway in ${namespace} can send spans`);
        return true;
      },
      45_000,
    );
    return traceId;
  }
  async function query(source: "prometheus", path: string): Promise<PrometheusSample[]>;
  async function query(source: "loki", path: string): Promise<LokiStream[]>;
  async function query(source: "prometheus" | "loki", path: string) {
    const result = await grafana(`/api/datasources/proxy/uid/occ-${source}${path}`);
    assert.equal(result.status, 200, redact(result.text));
    assert.ok(result.text !== undefined, "Expected Grafana datasource response text");
    const data = asRecord(asRecord(JSON.parse(result.text))?.data);
    const rows = readArray(data?.result, `${source} results`);
    return source === "prometheus" ? rows.map(readPrometheusSample) : rows.map(readLokiStream);
  }
  const waitFor: (
    description: string,
    operation: () => unknown,
    timeoutMs?: number,
  ) => Promise<unknown> = kubernetes.waitFor;
  return {
    waitFor,
    grafana,
    exportFixtureTrace,
    sources,
    secondarySources,
    agentId,
    secondaryAgentId,
    artifacts,
    async enableProductionTraceWatch() {
      // The chart stays namespace-scoped. Apply the production watch, Pod
      // permissions, and an exact second ingress peer to its real receiver.
      await apply({
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "ClusterRole",
        metadata: { name: collectorName },
        rules: [{ apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch"] }],
      });
      await apply({
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "ClusterRoleBinding",
        metadata: { name: collectorName },
        roleRef: {
          apiGroup: "rbac.authorization.k8s.io",
          kind: "ClusterRole",
          name: collectorName,
        },
        subjects: [{ kind: "ServiceAccount", name: collectorName, namespace: monitoring }],
      });
      await apply({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "second-trace-source", namespace: monitoring },
        spec: {
          podSelector: {
            matchLabels: {
              "app.kubernetes.io/instance": release,
              "app.kubernetes.io/component": "trace-collector",
            },
          },
          policyTypes: ["Ingress"],
          ingress: [
            {
              from: [
                {
                  namespaceSelector: {
                    matchLabels: { "kubernetes.io/metadata.name": secondarySources },
                  },
                  podSelector: {
                    matchLabels: {
                      "openclaw.dev/workload-role": "gateway",
                      "openclaw.dev/trace-export": "enabled",
                    },
                  },
                },
              ],
              ports: [{ protocol: "TCP", port: 4318 }],
            },
          ],
        },
      });
      await kubectl(
        "-n",
        monitoring,
        "set",
        "env",
        `deployment/${collectorName}`,
        "OCE_TRACE_GATEWAY_NAMESPACE=",
      );
      await kubectl(
        "-n",
        monitoring,
        "rollout",
        "status",
        `deployment/${collectorName}`,
        "--timeout=120s",
      );
    },
    async openBrowser() {
      // Reuse the native loopback-only forward and its bounded process cleanup.
      forwarding = await createRealKubernetesFixture({
        ...selection,
        gatewayImage: undefined,
        codexImage: undefined,
        databaseUrl: undefined,
      }).startPortForwardTarget(monitoring, `service/${release}-grafana`, "0:3000");
      const { url } = forwarding;
      assert.ok(typeof url === "string", "Expected Grafana port-forward URL");
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
      const login = await context.request.post(`${url}/login`, {
        data: { user: "admin", password },
      });
      assert.equal(login.status(), 200, "Grafana browser login failed");
      await mkdir(artifacts, { recursive: true });
      return { page: await context.newPage(), url };
    },
    query,
    async exportLog(
      body: string,
      { service = "demo-smoke", severity = "INFO", attributes = {} }: DemoLogOptions = {},
    ) {
      // Exercise Loki's actual OTLP endpoint; no Collector build or OCC lifecycle
      // is needed to prove this chart's ingestion and Grafana query connections.
      const result = await request(`http://${release}-loki.${monitoring}.svc:3100/otlp/v1/logs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          resourceLogs: [
            {
              resource: {
                attributes: [{ key: "service.name", value: { stringValue: service } }],
              },
              scopeLogs: [
                {
                  scope: { name: "demo-smoke" },
                  logRecords: [
                    {
                      timeUnixNano: `${BigInt(Date.now()) * 1_000_000n}`,
                      severityNumber: severityNumbers[severity],
                      severityText: severity,
                      body: { stringValue: body },
                      attributes: Object.entries(attributes).map(([key, value]) => ({
                        key,
                        value:
                          typeof value === "number"
                            ? { doubleValue: value }
                            : { stringValue: value },
                      })),
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(result.status, 204, redact(result.text));
    },
  };
}
