import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer, isIPv4, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";

import { asRecord } from "../../../packages/utils/src/objects.ts";
import { selfSigned, signedLeaf } from "../../../tests/helpers/certificates.ts";
import {
  agentPods,
  chatTurn,
  checkCodexWorkspaceFile,
  deployAgentRevision,
  idHash,
  readyGateway,
  stopAgent,
  type allowAgentAuditRead,
  type CodexAdmission,
  type GatewayPod,
} from "./agents.ts";
import {
  log,
  minute,
  modelAddress,
  run,
  waitFor,
  waitForChannelProxyReadiness,
  type ChannelProxyDeployment,
  type SmokeStep,
} from "./process.ts";
import { kubectl, modelEvents, wireField, type SmokeStack } from "./setup.ts";
import type { observeChannelProxyWorkspaceReads } from "./workspace-reads.ts";

/** Where the smoke reaches the shared public listener that serves channel callbacks. */
interface CallbackRouting {
  envoyNamespace: string;
  gatewayNamespace: string;
  listenerPort: number;
}

interface Observation {
  authority: string;
  authenticated: boolean;
  forwarded: boolean;
}
type ProxyCertificate = { key: string; cert: string };
interface ControlledProxy {
  url: string;
  address: string;
  port: number;
  authorization: string;
  observations: Observation[];
  active: () => number;
  reject: () => void;
  recover: () => void;
  replaceCertificate: (material: ProxyCertificate) => void;
  close: () => Promise<void>;
  unref: () => void;
}

function assertLocalGateway(address: unknown): asserts address is string {
  assert.ok(
    typeof address === "string" &&
      isIPv4(address) &&
      address !== "0.0.0.0" &&
      Object.values(networkInterfaces()).some((entries) =>
        entries?.some((entry) => entry.family === "IPv4" && entry.address === address),
      ),
    "the owned k3d bridge needs a local IPv4 gateway for channel proxies. " +
      "Run First Agent Smoke on the Linux Docker host that owns the bridge.",
  );
}

export async function readChannelProxyAddress(cluster: string): Promise<string> {
  let address: unknown;
  try {
    const { stdout } = await run("docker", ["network", "inspect", `k3d-${cluster}`]);
    address = JSON.parse(stdout)?.[0]?.IPAM?.Config?.[0]?.Gateway;
  } catch {
    throw new Error(
      "Cannot inspect the k3d bridge for channel proxies. Check the Docker context and cluster network on the Linux Docker host.",
    );
  }
  assertLocalGateway(address);
  return address;
}

async function proxyServer(address: string, tls?: ProxyCertificate): Promise<ControlledProxy> {
  const authorization = `Basic ${Buffer.from(`smoke:${randomBytes(24).toString("hex")}`).toString("base64")}`;
  const expected = Buffer.from(authorization);
  const observations: Observation[] = [];
  const sockets = new Set<Socket>();
  let accepting = true;
  const handle = (socket: Socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(15_000, () => socket.destroy());
    let buffered = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 16 * 1024) {
        return socket.destroy();
      }
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        return;
      }
      socket.off("data", receive);
      const lines = buffered.subarray(0, end).toString("latin1").split("\r\n");
      const authority = /^CONNECT ([^ ]+) HTTP\/1\.[01]$/.exec(lines.shift() ?? "")?.[1] ?? "";
      const header =
        lines
          .find((line) => /^proxy-authorization:/iu.test(line))
          ?.slice("proxy-authorization:".length)
          .trim() ?? "";
      const supplied = Buffer.from(header);
      const authenticated =
        supplied.length === expected.length && timingSafeEqual(supplied, expected);
      const observation = { authority, authenticated, forwarded: false };
      observations.push(observation);
      if (!authenticated || !accepting) {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (!/^(?:slack\.com|wss-primary\.slack\.com):443$/iu.test(authority)) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const rest = buffered.subarray(end + 4);
      const upstream = connect(443, modelAddress);
      sockets.add(upstream);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => {
        sockets.delete(upstream);
        socket.destroy();
      });
      upstream.on("error", () => socket.destroy());
      upstream.once("connect", () => {
        observation.forwarded = true;
        socket.setTimeout(0);
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (rest.length) {
          upstream.write(rest);
        }
        socket.pipe(upstream).pipe(socket);
      });
    };
    socket.on("data", receive);
  };
  const server = tls ? createTlsServer(tls, handle) : createServer(handle);
  // Track TCP connections before a TLS client can stall the handshake and delay cleanup.
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, address, resolve);
  });
  const bound = server.address();
  assert.ok(bound && typeof bound !== "string");
  return {
    url: `${tls ? "https" : "http"}://${bound.address}:${bound.port}`,
    address: bound.address,
    port: bound.port,
    authorization,
    observations,
    active: () => sockets.size,
    reject: () => {
      accepting = false;
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    recover: () => {
      accepting = true;
    },
    replaceCertificate: (material) => {
      assert.ok("setSecureContext" in server, "certificate replacement needs a TLS proxy");
      (server as TlsServer).setSecureContext(material);
    },
    unref: () => {
      server.unref();
      for (const socket of sockets) {
        socket.unref();
      }
    },
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startChannelProxies(
  address: string,
  material: ProxyCertificate,
  wrong: ProxyCertificate,
): Promise<[ControlledProxy, ControlledProxy, ControlledProxy]> {
  assertLocalGateway(address);
  const started: ControlledProxy[] = [];
  const open = async (tls?: ProxyCertificate) => {
    const proxy = await proxyServer(address, tls);
    started.push(proxy);
    assert.equal(proxy.address, address, "channel proxy bound outside the k3d bridge");
    return proxy;
  };
  try {
    return [await open(), await open(material), await open(wrong)];
  } catch (error) {
    await Promise.all(started.map((proxy) => proxy.close()));
    throw error;
  }
}

interface Installation {
  drivers: {
    compute: {
      configuration: {
        runtime: { channelEgress: Record<string, unknown> };
      };
    };
    token_service?: { id: "occ"; configuration: Record<string, never> };
  };
}
interface Values {
  channelEgress: Record<string, unknown>;
  gatewayRouting?: Record<string, unknown>;
  controlPlane?: Record<string, unknown>;
}

// Teams needs a public callback listener before an Agent can enable it. The smoke admits its
// platform namespace as the listener's ingress peer and sends unauthenticated callbacks from there.
const TEAMS_CALLBACK_HOSTNAME = "teams-callbacks.oce.localhost";
const TEAMS_CALLBACK_TLS_SECRET = "smoke-teams-callback-tls";

async function kubectlPatch(stack: SmokeStack, args: string[], patch: unknown) {
  const path = join(stack.directory, `channel-proxy-patch-${randomUUID()}.json`);
  try {
    await writeFile(path, JSON.stringify(patch), { flag: "wx", mode: 0o600 });
    await kubectl(stack, [...args, `--patch-file=${path}`]);
  } finally {
    await rm(path, { force: true });
  }
}

async function configureInstallation(
  stack: SmokeStack,
  proxies: ControlledProxy[],
  ca: string,
  callback: { key: string; cert: string },
  smokeStep: SmokeStep,
) {
  const valuesPath = join(stack.directory, "helm-values.json");
  const installationPath = join(stack.directory, "installation.yaml");
  const values = JSON.parse(await readFile(valuesPath, "utf8")) as Values;
  const installation = JSON.parse(
    (await run("yq", ["-o=json", ".", installationPath])).stdout,
  ) as Installation;
  const egress = installation.drivers.compute.configuration.runtime.channelEgress;
  assert.ok(
    egress && values.channelEgress.enabled === true,
    "Local Setup did not install managed channel egress",
  );
  const envoyNamespace = String(egress.envoyNamespace);
  const trust = { caSecretName: "smoke-channel-proxy-ca", caKey: "ca.pem" };
  await kubectl(stack, ["apply", "-f", "-"], {
    input: JSON.stringify({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: trust.caSecretName, namespace: envoyNamespace },
      type: "Opaque",
      stringData: { [trust.caKey]: ca },
    }),
  });
  const upstreamProxies = proxies.map(({ url, address }) => ({
    url,
    addresses: [`${address}/32`],
  }));
  Object.assign(egress, { upstreamProxies, proxyTrust: trust });
  Object.assign(values.channelEgress, { upstreamProxies, proxyTrust: trust });
  installation.drivers.token_service = { id: "occ", configuration: {} };
  // Helm owns Gateway routing; the channels domain reserves the callback hostname on the shared
  // public listener.
  assert.ok(values.gatewayRouting, "Local Setup did not install Gateway routing");
  const published = asRecord(values.gatewayRouting.public) ?? {};
  const domains = Array.isArray(published.domains) ? published.domains : [];
  assert.deepEqual(domains, [], "the smoke supplies the only public domain and its certificate");
  await kubectl(stack, ["apply", "-f", "-"], {
    input: JSON.stringify({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: TEAMS_CALLBACK_TLS_SECRET, namespace: stack.state.platformNamespace },
      type: "kubernetes.io/tls",
      stringData: { "tls.key": callback.key, "tls.crt": callback.cert },
    }),
  });
  values.gatewayRouting.public = {
    ...published,
    domains: [{ hostname: TEAMS_CALLBACK_HOSTNAME, purpose: "channels" }],
    tlsSecretName: TEAMS_CALLBACK_TLS_SECRET,
    ingressPeers: [
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": stack.state.platformNamespace },
        },
      },
    ],
  };
  const data = JSON.stringify(installation);
  await writeFile(installationPath, data, { mode: 0o600 });
  await kubectlPatch(
    stack,
    [
      "-n",
      stack.state.platformNamespace,
      "patch",
      "secret",
      "occ-installation-startup",
      "--type=merge",
    ],
    { stringData: { "installation.yaml": data } },
  );
  values.controlPlane = {
    ...values.controlPlane,
    installationChecksum: createHash("sha256").update(data).digest("hex"),
  };
  await writeFile(valuesPath, JSON.stringify(values), { mode: 0o600 });
  await smokeStep("channel-proxy-helm-wait", () =>
    run(
      "helm",
      [
        "upgrade",
        "openclaw-enterprise",
        "deploy/helm/openclaw-enterprise",
        "--namespace",
        stack.state.platformNamespace,
        "--kubeconfig",
        stack.kubeconfig,
        "--kube-context",
        stack.context,
        "-f",
        valuesPath,
        "--wait",
        "--timeout",
        "5m",
      ],
      { timeout: 6 * minute },
    ),
  );

  // Envoy Gateway reconciles its data-plane Deployment after Helm returns. Wait for
  // the new template and every live replica, including the CA Secret mount.
  const selector = [
    "app.kubernetes.io/component=proxy",
    "app.kubernetes.io/managed-by=envoy-gateway",
    `gateway.envoyproxy.io/owning-gateway-namespace=${String(egress.gatewayNamespace)}`,
    `gateway.envoyproxy.io/owning-gateway-name=${String(egress.gatewayName)}`,
  ].join(",");
  const hasTrust = (spec: Record<string, unknown>) => {
    const volumes = Array.isArray(spec.volumes) ? spec.volumes : [];
    const containers = Array.isArray(spec.containers) ? spec.containers : [];
    const volume = volumes
      .map(asRecord)
      .find((item) => asRecord(item?.secret)?.secretName === trust.caSecretName);
    return Boolean(
      volume &&
      containers
        .map(asRecord)
        .some((container) =>
          (Array.isArray(container?.volumeMounts) ? container.volumeMounts : [])
            .map(asRecord)
            .some(
              (mount) =>
                mount?.name === volume.name &&
                mount?.mountPath === "/etc/openclaw/channel-proxy-ca" &&
                mount?.readOnly === true,
            ),
        ),
    );
  };
  const envoyTrust = smokeStep("channel-proxy-envoy-trust-rollout", () =>
    waitFor(
      "channel Envoy data-plane trust rollout",
      async () => {
        const result = JSON.parse(
          (
            await kubectl(stack, [
              "-n",
              envoyNamespace,
              "get",
              "deployments,pods",
              "-l",
              selector,
              "-o",
              "json",
            ])
          ).stdout,
        ) as {
          items: {
            kind: string;
            metadata: { generation?: number; deletionTimestamp?: string };
            spec: Record<string, unknown>;
            status?: Record<string, unknown>;
          }[];
        };
        const deployments = result.items.filter((item) => item.kind === "Deployment");
        const pods = result.items.filter((item) => item.kind === "Pod");
        const desired = deployments.reduce(
          (total, item) => total + Number(item.spec.replicas ?? 1),
          0,
        );
        const deploymentsReady =
          deployments.length > 0 &&
          deployments.every((item) => {
            const status = item.status ?? {};
            const count = Number(item.spec.replicas ?? 1);
            return (
              Number(status.observedGeneration ?? 0) >= Number(item.metadata.generation ?? 1) &&
              Number(status.updatedReplicas ?? 0) === count &&
              Number(status.readyReplicas ?? 0) === count &&
              Number(status.replicas ?? 0) === count &&
              hasTrust(asRecord(asRecord(item.spec.template)?.spec) ?? {})
            );
          });
        const podsReady =
          pods.length === desired &&
          pods.every(
            (item) =>
              !item.metadata.deletionTimestamp &&
              hasTrust(item.spec) &&
              (Array.isArray(item.status?.conditions) ? item.status.conditions : [])
                .map(asRecord)
                .some((condition) => condition?.type === "Ready" && condition.status === "True"),
          );
        return {
          done: deploymentsReady && podsReady,
          state: { deployments: deployments.length, desired, pods: pods.length },
        };
      },
      4 * minute,
    ),
  );

  await waitForChannelProxyReadiness(envoyTrust, configureApiTrust(stack, ca, smokeStep));
  return {
    envoyNamespace: String(values.gatewayRouting.envoyNamespace ?? envoyNamespace),
    gatewayNamespace: stack.state.platformNamespace,
    listenerPort: Number(published.listenerPort ?? 8443),
  };
}

async function configureApiTrust(stack: SmokeStack, ca: string, smokeStep: SmokeStep) {
  // The API keeps its ordinary Gateway CA and adds only the smoke provider's public CA.
  const current = (
    await kubectl(stack, [
      "-n",
      stack.state.platformNamespace,
      "exec",
      "deployment/openclaw-enterprise-api",
      "-c",
      "api",
      "--",
      "sh",
      "-c",
      'if [ -n "${NODE_EXTRA_CA_CERTS:-}" ]; then cat "$NODE_EXTRA_CA_CERTS"; fi',
    ])
  ).stdout;
  await kubectl(stack, ["apply", "-f", "-"], {
    input: JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "smoke-provider-ca", namespace: stack.state.platformNamespace },
      data: { "ca.pem": `${current.trim()}\n${ca.trim()}\n` },
    }),
  });
  const patch = {
    spec: {
      template: {
        spec: {
          volumes: [{ name: "smoke-provider-ca", configMap: { name: "smoke-provider-ca" } }],
          containers: [
            {
              name: "api",
              env: [
                { name: "NODE_EXTRA_CA_CERTS", value: "/etc/openclaw/smoke-provider-ca/ca.pem" },
              ],
              volumeMounts: [
                {
                  name: "smoke-provider-ca",
                  mountPath: "/etc/openclaw/smoke-provider-ca",
                  readOnly: true,
                },
              ],
            },
          ],
        },
      },
    },
  };
  await kubectlPatch(
    stack,
    [
      "-n",
      stack.state.platformNamespace,
      "patch",
      "deployment",
      "openclaw-enterprise-api",
      "--type=strategic",
    ],
    patch,
  );
  await smokeStep("channel-proxy-api-rollout", () =>
    kubectl(
      stack,
      [
        "-n",
        stack.state.platformNamespace,
        "rollout",
        "status",
        "deployment/openclaw-enterprise-api",
        "--timeout=180s",
      ],
      { timeout: 4 * minute },
    ),
  );
  // Deployment readiness does not mean the Local Setup NodePort has switched
  // from the retired Pod. Verify the same host path the smoke API client uses.
  let consecutive = 0;
  await smokeStep("channel-proxy-host-route-readiness", () =>
    waitFor(
      "Local Setup API host route after rollout",
      async () => {
        try {
          const response = await fetch(new URL("/readyz", stack.origin), {
            redirect: "error",
            headers: { connection: "close" },
            signal: AbortSignal.timeout(2_000),
          });
          await response.body?.cancel();
          consecutive = response.ok ? consecutive + 1 : 0;
          return { done: consecutive >= 2, state: { status: response.status, consecutive } };
        } catch (error) {
          consecutive = 0;
          return { done: false, state: { error: (error as Error).name } };
        }
      },
      2 * minute,
    ),
  );
}

async function grantSource(
  stack: SmokeStack,
  admission: CodexAdmission,
  value: string,
  label: string,
) {
  const base = `/namespaces/${stack.namespaceId}`;
  const name = `smoke-${label}-${randomUUID()}`;
  const [credential, agent, role] = await Promise.all([
    stack.api("POST", `${base}/credential-sources`, { name, type: "static", secret: value }),
    stack.api("GET", `${base}/agents/${admission.agent.id}`),
    stack.api("POST", `${base}/iam/roles`, {
      name: `Smoke ${label} ${randomUUID()}`,
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    }),
  ]);
  await stack.api("POST", `${base}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: wireField(agent, "servicePrincipalId"),
    roleId: wireField(role, "id"),
    resourceKind: "credential_source",
    resourceId: wireField(credential, "id"),
  });
  return { id: wireField(credential, "id") as string, ref: wireField(credential, "ref") };
}

function codexNetworkPolicy(configuration: unknown): unknown {
  const plugins = asRecord(asRecord(configuration)?.plugins);
  const entries = asRecord(plugins?.entries);
  const config = asRecord(asRecord(entries?.codex)?.config);
  return asRecord(config?.appServer)?.networkProxy;
}

async function enableSlack(
  stack: SmokeStack,
  admission: CodexAdmission,
  suffix: "a" | "b",
  proxy: ControlledProxy,
) {
  const base = `/namespaces/${stack.namespaceId}`;
  const [configuration, appSource, botSource, credential] = await Promise.all([
    stack.api("GET", `${base}/configurations/${admission.configurationId}`) as Promise<{
      values: unknown;
      secretBindings?: Record<string, unknown>;
    }>,
    grantSource(
      stack,
      admission,
      `xapp-1-ASMOKE${suffix.toUpperCase()}-${suffix}`,
      `${suffix}-slack_app_token`,
    ),
    grantSource(stack, admission, `xoxb-smoke-${suffix}`, `${suffix}-slack_bot_token`),
    grantSource(stack, admission, proxy.authorization, `${suffix}-proxy`),
  ]);
  const harnessPolicy = structuredClone(codexNetworkPolicy(configuration.values));
  const bindings = {
    ...configuration.secretBindings,
    SLACK_APP_TOKEN: {
      source: appSource.ref,
      delivery: { type: "env" },
    },
    SLACK_BOT_TOKEN: {
      source: botSource.ref,
      delivery: { type: "env" },
    },
  };
  const values = asRecord(configuration.values);
  const plugins = asRecord(values?.plugins);
  const entries = asRecord(plugins?.entries);
  assert.ok(values && plugins && entries, "Codex Configuration has no plugin entries");
  plugins.allow = [...new Set([...(Array.isArray(plugins.allow) ? plugins.allow : []), "slack"])];
  entries.slack = { enabled: true };
  values.channels = {
    slack: {
      enabled: true,
      mode: "socket",
      appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      dmPolicy: suffix === "a" ? "allowlist" : "disabled",
      ...(suffix === "a" ? { allowFrom: ["USMOKE001"], streaming: { mode: "off" } } : {}),
      groupPolicy: "allowlist",
    },
  };
  await Promise.all([
    stack.api("PATCH", `${base}/configurations/${admission.configurationId}`, {
      values,
      secretBindings: bindings,
    }),
    stack.api("PATCH", `${base}/agents/${admission.agent.id}`, {
      networkProxy: { url: proxy.url, credentialSourceId: credential.id },
    }),
  ]);
  return { credential, botSourceId: botSource.id, harnessPolicy };
}

// Combine Slack and Teams on one Agent. OCC validates the smoke app password against the
// stand-in Microsoft OAuth endpoint; the Gateway's own Microsoft traffic needs no success.
async function enableTeams(stack: SmokeStack, admission: CodexAdmission) {
  const base = `/namespaces/${stack.namespaceId}`;
  const configuration = (await stack.api(
    "GET",
    `${base}/configurations/${admission.configurationId}`,
  )) as { values: unknown; secretBindings?: Record<string, unknown> };
  // Channel credentials are Credential Sources, as for the Slack tokens.
  const password = await grantSource(
    stack,
    admission,
    `smoke-teams-${randomUUID()}`,
    "teams-password",
  );
  const values = asRecord(configuration.values);
  const plugins = asRecord(values?.plugins);
  const entries = asRecord(plugins?.entries);
  const channels = asRecord(values?.channels);
  assert.ok(values && plugins && entries && channels, "Slack Configuration has no channels");
  plugins.allow = [...new Set([...(Array.isArray(plugins.allow) ? plugins.allow : []), "msteams"])];
  entries.msteams = { enabled: true };
  channels.msteams = {
    enabled: true,
    appId: randomUUID(),
    tenantId: randomUUID(),
    appPassword: { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" },
    authType: "secret",
    dmPolicy: "disabled",
  };
  await stack.api("PATCH", `${base}/configurations/${admission.configurationId}`, {
    values,
    secretBindings: {
      ...configuration.secretBindings,
      MSTEAMS_APP_PASSWORD: { source: password.ref, delivery: { type: "env" } },
    },
  });
}

async function gatewayEnvironment(
  stack: SmokeStack,
  gateway: GatewayPod,
): Promise<Record<string, string>> {
  const { stdout } = await kubectl(stack, [
    "-n",
    gateway.namespace,
    "exec",
    gateway.pod,
    "-c",
    "gateway",
    "--",
    "node",
    "-p",
    "JSON.stringify(Object.fromEntries(['APP_SERVER_URL','NODE_USE_ENV_PROXY','NO_PROXY','OPENCLAW_PROXY_ACTIVE'].map((n)=>[n,process.env[n]??''])))",
  ]);
  return JSON.parse(stdout.trim()) as Record<string, string>;
}

// One unauthenticated POST and one GET to an Agent's Teams callback URL, sent through the public
// listener from a Pod in the platform namespace, its admitted ingress peer.
async function callbackStatuses(
  stack: SmokeStack,
  routing: CallbackRouting,
  agentId: string,
  ca: string,
): Promise<{ post: number; get: number }> {
  const namespace = stack.state.platformNamespace;
  // Channel egress owns another Gateway in this namespace, so select the Envoy Service of the
  // Gateway that has the public listener.
  const { stdout: gateways } = await kubectl(stack, [
    "-n",
    routing.gatewayNamespace,
    "get",
    "gateway",
    "-o",
    "json",
  ]);
  const published = (
    JSON.parse(gateways) as {
      items: { metadata: { name: string }; spec?: { listeners?: { name?: string }[] } }[];
    }
  ).items.filter((item) => item.spec?.listeners?.some(({ name }) => name === "public"));
  assert.equal(published.length, 1, "one Gateway must have the public listener");
  const { stdout: service } = await kubectl(stack, [
    "-n",
    routing.envoyNamespace,
    "get",
    "service",
    "-l",
    `gateway.envoyproxy.io/owning-gateway-namespace=${routing.gatewayNamespace},gateway.envoyproxy.io/owning-gateway-name=${published[0]!.metadata.name}`,
    "-o",
    "jsonpath={.items[0].metadata.name}",
  ]);
  const { stdout: image } = await kubectl(stack, [
    "-n",
    namespace,
    "get",
    "deployment/openclaw-enterprise-api",
    "-o",
    'jsonpath={.spec.template.spec.containers[?(@.name=="api")].image}',
  ]);
  const target = `https://${service.trim()}.${routing.envoyNamespace}.svc:${String(routing.listenerPort)}/namespaces/${stack.namespaceId}/agents/${agentId}/channels/msteams`;
  // Prints both statuses, or the code of the connection error.
  const script = String.raw`const h=require('node:https');const send=(method)=>new Promise((ok,fail)=>{const r=h.request(process.env.TARGET,{method,servername:process.env.CALLBACK_HOST,headers:{host:process.env.CALLBACK_HOST,'content-type':'application/json'},ca:process.env.CA,timeout:10000},(res)=>{res.resume();ok(res.statusCode)});r.on('timeout',()=>r.destroy(new Error('timeout')));r.on('error',fail);r.end(method==='POST'?'{}':undefined)});(async()=>({post:await send('POST'),get:await send('GET')}))().catch((e)=>({error:e.code||e.message})).then((result)=>console.log(JSON.stringify(result)));`;
  const name = `teams-callback-probe-${randomUUID().slice(0, 8)}`;
  const overrides = {
    spec: {
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name,
          image: image.trim(),
          // Stay up so that each request runs through `kubectl exec`.
          command: ["node", "-e", "setInterval(() => {}, 60_000)"],
          env: [
            { name: "TARGET", value: target },
            { name: "CALLBACK_HOST", value: TEAMS_CALLBACK_HOSTNAME },
            { name: "CA", value: ca },
          ],
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
        },
      ],
    },
  };
  try {
    await kubectl(stack, [
      "-n",
      namespace,
      "run",
      name,
      "--restart=Never",
      `--image=${image.trim()}`,
      `--overrides=${JSON.stringify(overrides)}`,
    ]);
    await kubectl(stack, [
      "-n",
      namespace,
      "wait",
      "--for=condition=Ready",
      `pod/${name}`,
      "--timeout=90s",
    ]);
    // k3s adds a new Pod's address to the listener's NetworkPolicy shortly after the Pod starts,
    // and rejects its connections until then. A rejected connection is a refused one, so only
    // that error is tried again.
    let refused = 0;
    const statuses = await waitFor<{ post: number; get: number }>(
      "the public listener to admit the Teams callback probe",
      async () => {
        const { stdout } = await kubectl(
          stack,
          ["-n", namespace, "exec", name, "--", "node", "-e", script],
          { timeout: minute },
        );
        const result = JSON.parse(stdout.trim()) as
          { post: number; get: number } | { error: string };
        if (!("error" in result)) {
          log(`Teams callback probe answered after ${String(refused)} refused attempts`);
          return { done: true, value: result };
        }
        assert.equal(
          result.error,
          "ECONNREFUSED",
          `the Teams callback probe failed: ${result.error}`,
        );
        refused += 1;
        return { state: result };
      },
      minute,
    );
    assert(statuses);
    return statuses;
  } catch (error) {
    // Name what the listener path looked like when the request failed.
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${await callbackRouteState(stack, routing, service.trim())}`,
      { cause: error },
    );
  } finally {
    await kubectl(stack, [
      "-n",
      namespace,
      "delete",
      "pod",
      name,
      "--ignore-not-found=true",
      "--now",
    ]);
  }
}

// The Gateway listener, Teams routes, Envoy Service and NetworkPolicies behind the callback URL.
async function callbackRouteState(
  stack: SmokeStack,
  routing: CallbackRouting,
  service: string,
): Promise<string> {
  const envoyNamespace = routing.envoyNamespace;
  const reads: [string, string[]][] = [
    [
      "Gateway listeners",
      [
        "-n",
        routing.gatewayNamespace,
        "get",
        "gateway",
        "-o",
        "jsonpath={.items[*].status.listeners}",
      ],
    ],
    [
      "Teams HTTPRoutes",
      [
        "get",
        "httproute",
        "-A",
        "-o",
        'jsonpath={range .items[?(@.spec.parentRefs[0].sectionName=="public")]}{.metadata.namespace}/{.metadata.name} {.status.parents}{"\\n"}{end}',
      ],
    ],
    [
      "Envoy Service ports",
      ["-n", envoyNamespace, "get", "service", service, "-o", "jsonpath={.spec.ports}"],
    ],
    [
      "Envoy endpoints",
      [
        "-n",
        envoyNamespace,
        "get",
        "endpointslice",
        "-l",
        `kubernetes.io/service-name=${service}`,
        "-o",
        "jsonpath={range .items[*]}{.ports} {.endpoints[*].conditions}{end}",
      ],
    ],
    [
      "Envoy NetworkPolicies",
      [
        "-n",
        envoyNamespace,
        "get",
        "networkpolicy",
        "-o",
        'jsonpath={range .items[*]}{.metadata.name}: {.spec.ingress}{"\\n"}{end}',
      ],
    ],
  ];
  const lines = [];
  for (const [label, args] of reads) {
    try {
      lines.push(`${label}: ${(await kubectl(stack, args)).stdout.trim()}`);
    } catch (error) {
      lines.push(
        `${label}: unavailable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  return lines.join("\n");
}

async function rawConnect(
  stack: SmokeStack,
  gateway: GatewayPod,
  authority: string,
): Promise<number> {
  const script = String.raw`const n=require('node:net');const p=new URL(process.env.HTTPS_PROXY);const a=process.argv[1];const s=n.connect(Number(p.port),p.hostname,()=>s.write('CONNECT '+a+' HTTP/1.1\r\nHost: '+a+'\r\n\r\n'));let b='';s.setTimeout(10000,()=>s.destroy());s.on('data',x=>{b+=x;const m=/^HTTP\/1\.[01] (\d+)/.exec(b);if(m){console.log(m[1]);s.destroy()}});s.on('error',()=>process.exitCode=2);`;
  const { stdout } = await kubectl(
    stack,
    [
      "-n",
      gateway.namespace,
      "exec",
      gateway.pod,
      "-c",
      "gateway",
      "--",
      "node",
      "-e",
      script,
      authority,
    ],
    { timeout: 20_000 },
  );
  return Number(stdout.trim());
}

async function assertForwardedConnect(
  stack: SmokeStack,
  gateway: GatewayPod,
  proxy: ControlledProxy,
) {
  const before = proxy.observations.length;
  assert.equal(await rawConnect(stack, gateway, "slack.com:443"), 200);
  assert.ok(
    proxy.observations
      .slice(before)
      .some((item) => item.authority === "slack.com:443" && item.authenticated && item.forwarded),
    "the selected proxy saw no new authenticated Gateway tunnel",
  );
}

function proxyCounts(proxies: ControlledProxy[]): number[] {
  return proxies.map((proxy) => proxy.observations.length);
}

async function providerConnections(): Promise<number> {
  return (await modelEvents()).filter((event) => event.event === "connection").length;
}

async function managedProxy(stack: SmokeStack, gateway: GatewayPod): Promise<URL> {
  const { stdout } = await kubectl(stack, [
    "-n",
    gateway.namespace,
    "exec",
    gateway.pod,
    "-c",
    "gateway",
    "--",
    "node",
    "-p",
    "process.env.HTTPS_PROXY",
  ]);
  return new URL(stdout.trim());
}

async function deniedTcp(stack: SmokeStack, gateway: GatewayPod, host: string, port: number) {
  const script = `const net=require("node:net");const s=net.connect(Number(process.argv[2]),process.argv[1]);s.setTimeout(2000);s.once("connect",()=>{console.log("connected");s.destroy()});s.once("timeout",()=>{console.log("denied");s.destroy()});s.once("error",()=>console.log("denied"));`;
  const { stdout } = await kubectl(
    stack,
    [
      "-n",
      gateway.namespace,
      "exec",
      gateway.pod,
      "-c",
      "gateway",
      "--",
      "node",
      "-e",
      script,
      host,
      String(port),
    ],
    { timeout: 10_000 },
  );
  assert.equal(stdout.trim(), "denied", `Gateway unexpectedly connected to ${host}:${port}`);
}

async function socketCount(caller: string): Promise<number> {
  return (await modelEvents()).filter(
    (event) => event.event === "slack-socket" && event.caller === caller,
  ).length;
}

async function waitSocket(caller: string, previous = 0) {
  await waitFor(
    `controlled Slack Socket Mode ${caller}`,
    async () => ({ done: (await socketCount(caller)) > previous }),
    3 * minute,
  );
}

async function agentAuditRows(stack: SmokeStack, agentId: string): Promise<unknown[]> {
  assert.match(stack.namespaceId, /^ns_[a-f0-9-]+$/u);
  assert.match(agentId, /^agt_[a-f0-9-]+$/u);
  // The public audit endpoint requires a human session. Inspect the persisted
  // rows through the disposable PostgreSQL Pod's local socket instead.
  const sql = `SELECT coalesce(json_agg(to_jsonb(event)), '[]'::json)
    FROM occ.audit_events AS event
    WHERE namespace_id = '${stack.namespaceId}'
      AND (resource_id = '${agentId}' OR details->>'agentId' = '${agentId}');`;
  const { stdout } = await kubectl(
    stack,
    [
      "-n",
      stack.state.platformNamespace,
      "exec",
      "-i",
      "postgres-0",
      "-c",
      "postgres",
      "--",
      "sh",
      "-c",
      'exec psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB"',
    ],
    { input: sql },
  );
  const rows: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(rows) && rows.length > 0, "Agent audit rows are missing");
  return rows;
}

interface ProxyDeployment {
  admission: CodexAdmission;
  revisionId: string;
  readGateway: () => Promise<GatewayPod>;
}

async function containment(
  stack: SmokeStack,
  { admission, revisionId, readGateway }: ProxyDeployment,
  credentials: string[],
  harnessPolicy: unknown,
) {
  const credentialForms = credentials.flatMap((value) => {
    const token = value.replace(/^Basic /u, "");
    const decoded = Buffer.from(token, "base64").toString("utf8");
    const password = decoded.slice(decoded.indexOf(":") + 1);
    return [value, Buffer.from(value).toString("base64"), token, decoded, password];
  });
  const base = `/namespaces/${stack.namespaceId}/agents/${admission.agent.id}`;
  const gateway = await readGateway();
  const pods = await agentPods(stack, admission.agent.id);
  const harness = pods.find(
    (pod) => pod.metadata.labels?.["openclaw.dev/workload-role"] === "agent",
  );
  assert.ok(harness, "dedicated Harness Pod is missing");
  const [
    agent,
    revision,
    audit,
    inspection,
    publicLogs,
    gatewayPod,
    harnessPod,
    gatewayLog,
    policies,
  ] = await Promise.all([
    stack.api("GET", base),
    stack.api("GET", `${base}/revisions/${revisionId}`),
    agentAuditRows(stack, admission.agent.id),
    stack.api("GET", `${base}/deployments/${revisionId}/runtime`),
    stack.api("GET", `${base}/deployments/${revisionId}/runtime/logs?source=gateway`),
    kubectl(stack, ["-n", gateway.namespace, "get", "pod", gateway.pod, "-o", "json"]),
    kubectl(stack, [
      "-n",
      harness.metadata.namespace,
      "get",
      "pod",
      harness.metadata.name,
      "-o",
      "json",
    ]),
    kubectl(stack, ["-n", gateway.namespace, "logs", gateway.pod, "-c", "gateway"]),
    kubectl(stack, ["-n", gateway.namespace, "get", "networkpolicy", "-o", "json"]),
  ]);
  for (const text of [
    JSON.stringify(agent),
    JSON.stringify(revision),
    JSON.stringify(audit),
    JSON.stringify(inspection),
    JSON.stringify(publicLogs),
    gatewayPod.stdout,
    harnessPod.stdout,
    gatewayLog.stdout,
  ]) {
    for (const credential of credentialForms) {
      assert.ok(
        !text.includes(credential),
        "proxy credential escaped its Envoy-only delivery boundary",
      );
    }
  }
  assert.deepEqual(
    codexNetworkPolicy(wireField(revision, "configuration")),
    harnessPolicy,
    "channel proxy changed the Harness network policy",
  );
  const gatewayData = JSON.parse(gatewayPod.stdout);
  const gatewayEnv = gatewayData.spec.containers.flatMap(
    (container: { env?: { name: string; valueFrom?: { secretKeyRef?: unknown } }[] }) =>
      container.env ?? [],
  );
  const stagedName = `gateway-secrets-${idHash(admission.agent.id)}-${idHash(revisionId)}`;
  for (const name of ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]) {
    const projection = asRecord(
      gatewayEnv.find((item: { name: string }) => item.name === name)?.valueFrom?.secretKeyRef,
    );
    assert.ok(projection, "Slack credentials must reference the Gateway revision's delivery copy");
    assert.equal(projection.name, stagedName);
    assert.equal(projection.key, name);
    assert.equal(projection.optional ?? false, false);
  }
  const harnessData = JSON.parse(harnessPod.stdout);
  const env = harnessData.spec.containers.flatMap(
    (container: { env?: { name: string; value?: string }[] }) => container.env ?? [],
  );
  assert.ok(
    !env.some((item: { name: string }) =>
      ["HTTPS_PROXY", "SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"].includes(item.name),
    ),
    "Gateway channel credentials or proxy were injected into the Harness",
  );
  const policyList = JSON.parse(policies.stdout) as {
    items: { spec: { podSelector?: { matchLabels?: Record<string, string> } } }[];
  };
  const selected = policyList.items.filter(
    (policy) => policy.spec.podSelector?.matchLabels?.["openclaw.dev/workload-role"] === "agent",
  );
  for (const policy of selected) {
    assert.ok(
      !JSON.stringify(policy.spec).includes("channel-egress"),
      "Harness acquired a channel proxy grant",
    );
  }
  return gateway;
}

async function proveChannelAudit(
  reader: Awaited<ReturnType<typeof allowAgentAuditRead>>,
  revision: string,
  directory: string,
) {
  const nonce = `OCE_SMOKE_${randomUUID()}`;
  const file = join(directory, "smoke-slack-nonce");
  await writeFile(file, nonce, { flag: "wx", mode: 0o644 });
  try {
    await chmod(file, 0o644);
    await waitFor(
      "the local Slack stand-in to receive the Agent reply",
      async () => {
        const events = (await modelEvents()).filter(
          (e) => e.caller === "A" && e.event?.startsWith("slack-"),
        );
        return {
          done: events.some((e) => e.event === "slack-dm-answered"),
          state: events.slice(-12).map((e) => e.method ?? e.event),
        };
      },
      2 * minute,
    );
    const seen = await waitFor(
      "both protected channel observations",
      async () => {
        const page = await reader.readAudit(undefined, undefined, 6);
        const records = page.events
          .filter((e) => e.event === "agent_activity")
          .filter((e) => e.details.agentRevisionId === revision && e.details.channelId === "slack");
        assert.ok(!JSON.stringify(records).includes(nonce), "channel text appeared in metadata");
        const input = records.find(
          (e) =>
            e.action === "agent.message.received" &&
            e.details.provenance === "message_received_hook",
        );
        const output = records.find(
          (e) =>
            e.action === "agent.message.sent" &&
            e.details.provenance === "message_sent_hook" &&
            e.details.sendSuccess,
        );
        const captured = (event: typeof input, kind: string) => {
          const item = event?.content.find((d) => d.kind === kind);
          return event && item?.status === "captured" ? { id: event.id, ref: item.ref } : undefined;
        };
        const sent = captured(output, "message_output");
        const received = captured(input, "message_input");
        return {
          done: !!(sent && received),
          value: { sent, received },
          state: records.map((e) => [e.action, e.content.map((d) => d.status)]),
        };
      },
      minute,
    );
    assert.ok(seen?.received && seen.sent);
    for (const { id, ref } of [seen.received, seen.sent]) {
      const text = wireField(await reader.readContent(id, ref), "content");
      assert.ok(
        typeof text === "string" && text.includes(nonce),
        "saved channel text differs from fixture",
      );
    }
    log("installed Slack channel saved both sides of the simulated message exchange");
  } finally {
    await rm(file, { force: true });
  }
}

export function deployInitialChannelPair<Admission, Revision>(
  smokeStep: SmokeStep,
  [a, b]: readonly [Admission, Admission],
  deploy: (
    admission: Admission,
    context: ChannelProxyDeployment,
    stopPolling: AbortSignal,
  ) => Promise<Revision>,
) {
  return smokeStep("channel-proxy-initial-deploy", async () => {
    const stopPolling = new AbortController();
    const start = async (admission: Admission, context: ChannelProxyDeployment) =>
      deploy(admission, context, stopPolling.signal);
    const pair = [
      start(a, "channel-proxy-initial-deploy-a"),
      start(b, "channel-proxy-initial-deploy-b"),
    ] as const;
    try {
      return await Promise.all(pair);
    } catch (firstFailure) {
      // Cleanup stops both Agents. Let the other deployment finish its current
      // operation before handing control back, even if it also fails.
      stopPolling.abort();
      await Promise.allSettled(pair);
      throw firstFailure;
    }
  });
}

export async function proveControlledChannelProxy(
  stack: SmokeStack,
  admissions: [CodexAdmission, CodexAdmission],
  modelDirectory: string,
  { step: smokeStep, move }: ReturnType<typeof observeChannelProxyWorkspaceReads>,
  auditReader: Awaited<ReturnType<typeof allowAgentAuditRead>>,
) {
  const [address, ca] = await Promise.all([
    readChannelProxyAddress(stack.state.cluster),
    readFile(join(modelDirectory, "ca.pem"), "utf8"),
  ]);
  // Keep CA-signed leaf issuance serial so OpenSSL does not race on ca.srl.
  const [[material, wrong, callback], untrusted] = await Promise.all([
    (async () => {
      const caPaths = {
        caPath: join(modelDirectory, "ca.pem"),
        caKeyPath: join(modelDirectory, "ca-key.pem"),
      };
      const leaf = await signedLeaf(modelDirectory, caPaths, {
        name: "channel-proxy",
        commonName: address,
        subjectAltName: `IP:${address}`,
      });
      const wrongLeaf = await signedLeaf(modelDirectory, caPaths, {
        name: "channel-proxy-wrong",
        commonName: "wrong.invalid",
        subjectAltName: "DNS:wrong.invalid",
      });
      const callbackLeaf = await signedLeaf(modelDirectory, caPaths, {
        name: "teams-callback",
        commonName: TEAMS_CALLBACK_HOSTNAME,
        subjectAltName: `DNS:${TEAMS_CALLBACK_HOSTNAME}`,
      });
      return [leaf, wrongLeaf, callbackLeaf] as const;
    })(),
    selfSigned(modelDirectory, {
      name: "channel-proxy-untrusted",
      commonName: address,
      subjectAltName: `IP:${address}`,
    }),
  ]);
  const proxies = await startChannelProxies(address, material, wrong);
  const [http, https, bad] = proxies;
  const gatewayNamespaces = new Map<string, string>();
  let scenarioError: unknown;
  let scenarioFailed = false;
  try {
    const routing = await configureInstallation(stack, proxies, ca, callback, smokeStep);
    const [a, b] = admissions;
    const [aSetup, bSetup] = await Promise.all([
      enableSlack(stack, a, "a", http),
      enableSlack(stack, b, "b", https),
    ]);
    // Keep the timing label with the Agent and revision that produced it.
    // Read the Pod only when the scenario reaches its existing readiness check.
    async function deploy(
      admission: CodexAdmission,
      context: ChannelProxyDeployment,
      stopPolling?: AbortSignal,
    ): Promise<ProxyDeployment> {
      const agentId = admission.agent.id;
      const revision = await deployAgentRevision(
        stack,
        admission.agent,
        { smokeStep, context },
        { stopPolling },
      );
      return {
        admission,
        revisionId: revision.id,
        readGateway: () => readyGateway(stack, agentId, revision, context),
      };
    }
    const [initialA, initialB] = await deployInitialChannelPair(smokeStep, admissions, deploy);
    const aRevision = initialA.revisionId;
    await Promise.all([waitSocket("A"), waitSocket("B")]);
    const admissionEvents = await modelEvents();
    for (const caller of ["A", "B"]) {
      const peers = new Set(
        admissionEvents
          .filter(
            (event) =>
              event.event === "slack-api" &&
              event.method === "auth.test" &&
              event.caller === caller,
          )
          .map((event) => event.peer)
          .filter(Boolean),
      );
      assert.ok(
        peers.size >= 2,
        `${caller}: OCC validation and Gateway traffic did not use independent routes`,
      );
    }
    assert.ok(
      http.observations.some((item) => item.forwarded && item.authenticated),
      "HTTP proxy saw no authenticated Gateway tunnel",
    );
    assert.ok(
      https.observations.some((item) => item.forwarded && item.authenticated),
      "HTTPS/private-CA proxy saw no authenticated Gateway tunnel",
    );
    assert.ok(
      [...http.observations, ...https.observations].every((item) => item.authenticated),
      "a proxy received an unauthenticated CONNECT",
    );
    const [aGateway, bGateway] = await Promise.all([
      containment(
        stack,
        initialA,
        proxies.map((proxy) => proxy.authorization),
        aSetup.harnessPolicy,
      ),
      containment(
        stack,
        initialB,
        proxies.map((proxy) => proxy.authorization),
        bSetup.harnessPolicy,
      ),
    ]);
    gatewayNamespaces.set(a.agent.id, aGateway.namespace);
    gatewayNamespaces.set(b.agent.id, bGateway.namespace);
    // Every channel Gateway gets the process-wide proxy environment. These Slack-only
    // Gateways reached the Slack stand-in with it, and kept their direct Harness route.
    for (const gateway of [aGateway, bGateway]) {
      const environment = await gatewayEnvironment(stack, gateway);
      assert.equal(environment.NODE_USE_ENV_PROXY, "1");
      assert.equal(environment.OPENCLAW_PROXY_ACTIVE, "1");
      assert.ok(
        environment.NO_PROXY!.split(",").includes(new URL(environment.APP_SERVER_URL!).hostname),
        "a Slack Gateway would send its Harness connection to the channel proxy",
      );
    }
    const deniedAuthorities = [
      "example.org:443",
      "169.254.169.254:443",
      "10.0.0.1:443",
      "0xa.0x.0x.1:443",
      "slack.com:80",
    ];
    const deniedObservations = () =>
      proxies.map(
        (proxy) =>
          proxy.observations.filter((item) => deniedAuthorities.includes(item.authority)).length,
      );
    const before = deniedObservations();
    const policyDenials = await Promise.allSettled([
      managedProxy(stack, bGateway).then((peerListener) =>
        deniedTcp(stack, aGateway, peerListener.hostname, Number(peerListener.port)),
      ),
      deniedTcp(stack, aGateway, modelAddress, 443),
      ...deniedAuthorities.map(async (authority) => {
        assert.equal(
          await rawConnect(stack, aGateway, authority),
          403,
          `Envoy accepted forbidden ${authority}`,
        );
      }),
    ]);
    for (const denial of policyDenials) {
      if (denial.status === "rejected") {
        throw denial.reason;
      }
    }
    assert.deepEqual(deniedObservations(), before, "a denied route reached an upstream proxy");
    // Envoy admits the hosts that serve Slack file downloads. The controlled proxies serve only
    // the Slack stand-in and refuse them, so a recorded tunnel shows that Envoy forwarded it.
    for (const authority of ["files.slack.com:443", "files.slack-files.com:443"]) {
      assert.equal(await rawConnect(stack, aGateway, authority), 502, authority);
      assert.ok(
        proxies.some((proxy) =>
          proxy.observations.some((item) => item.authority === authority && item.authenticated),
        ),
        `Envoy did not forward ${authority}`,
      );
    }
    const beforeModel = proxyCounts(proxies);
    await chatTurn(stack, a.agent, aRevision);
    assert.deepEqual(proxyCounts(proxies), beforeModel, "Harness model turn used a channel proxy");

    const beforeDirectory = proxyCounts(proxies);
    const directory = await stack.api(
      "POST",
      `/namespaces/${stack.namespaceId}/channel-directory/lookup`,
      {
        provider: "slack",
        sourceId: aSetup.botSourceId,
        kind: "channels",
        query: "smoke",
        agentId: a.agent.id,
      },
    );
    assert.ok(
      JSON.stringify(directory).includes("CSMOKE"),
      "OCC directory did not use the independent managed route",
    );
    assert.deepEqual(proxyCounts(proxies), beforeDirectory, "OCC directory used an Agent proxy");

    await proveChannelAudit(auditReader, aRevision, modelDirectory);

    const bSockets = await socketCount("B");
    https.reject();
    const providerBefore407 = await providerConnections();
    const otherProxiesBefore407 = [http.observations.length, bad.observations.length];
    assert.equal(
      await rawConnect(stack, bGateway, "slack.com:443"),
      407,
      "proxy authentication failure did not reach the Gateway",
    );
    assert.equal(await providerConnections(), providerBefore407, "407 fell back to the provider");
    assert.deepEqual(
      [http.observations.length, bad.observations.length],
      otherProxiesBefore407,
      "407 fell back to another proxy",
    );
    assert.equal(
      await rawConnect(stack, aGateway, "slack.com:443"),
      200,
      "peer Agent failed during the other proxy's outage",
    );
    https.recover();
    await waitSocket("B", bSockets);

    // Agent B adds Teams behind the same HTTPS proxy. The Teams SDK needs Node's
    // process-wide proxy, which must still leave the Harness route and Slack working.
    await enableTeams(stack, b);
    const bSocketsBeforeTeams = await socketCount("B");
    const teamsRevision = (await deployAgentRevision(stack, b.agent)).id;
    await waitSocket("B", bSocketsBeforeTeams);
    const teamsGateway = await readyGateway(stack, b.agent.id, teamsRevision);
    const teamsEnvironment = await gatewayEnvironment(stack, teamsGateway);
    assert.equal(teamsEnvironment.NODE_USE_ENV_PROXY, "1");
    assert.equal(teamsEnvironment.OPENCLAW_PROXY_ACTIVE, "1");
    assert.ok(
      teamsEnvironment
        .NO_PROXY!.split(",")
        .includes(new URL(teamsEnvironment.APP_SERVER_URL!).hostname),
      "the Teams Gateway would send its Harness connection to the channel proxy",
    );
    // A declared Teams destination reaches the selected proxy, which refuses it here
    // because the controlled proxy serves only the Slack stand-in.
    const teamsProxyBefore = https.observations.length;
    assert.equal(await rawConnect(stack, teamsGateway, "graph.microsoft.com:443"), 502);
    assert.ok(
      https.observations
        .slice(teamsProxyBefore)
        .some((item) => item.authority === "graph.microsoft.com:443" && item.authenticated),
      "the Teams destination did not reach the selected upstream proxy",
    );
    // Without Teams fileHosts, Envoy refuses storage before any proxy sees it.
    const storageProxyBefore = proxyCounts(proxies);
    assert.equal(await rawConnect(stack, teamsGateway, "tenant.sharepoint.com:443"), 403);
    assert.deepEqual(proxyCounts(proxies), storageProxyBefore, "Envoy forwarded unlisted storage");
    // The serving Teams revision's callback route reaches its Gateway: Envoy passes the exact
    // POST without the OCE API key, and the Teams SDK refuses it without Microsoft's signed
    // token. No other method is routed.
    assert.deepEqual(await callbackStatuses(stack, routing, b.agent.id, ca), {
      post: 401,
      get: 404,
    });
    const teamsModelBefore = proxyCounts(proxies);
    await chatTurn(stack, b.agent, teamsRevision);
    assert.deepEqual(
      proxyCounts(proxies),
      teamsModelBefore,
      "a Teams Agent's Harness model turn used a channel proxy",
    );

    const base = `/namespaces/${stack.namespaceId}/agents/${a.agent.id}`;
    const runningRevision = await stack.api("GET", `${base}/revisions/${aRevision}`);
    // Each proxy accepts a different credential. A fresh CONNECT must still use
    // the serving slot's old value until redeploy picks up the same Source's replacement.
    const credentialSourceId = aSetup.credential.id;
    await stack.api(
      "PATCH",
      `/namespaces/${stack.namespaceId}/credential-sources/${credentialSourceId}`,
      {
        secret: https.authorization,
      },
    );
    await stack.api("PATCH", base, {
      networkProxy: { url: https.url, credentialSourceId },
    });
    const [edited, unchangedRevision, unchangedGateway] = await Promise.all([
      stack.api("GET", base),
      stack.api("GET", `${base}/revisions/${aRevision}`),
      readyGateway(stack, a.agent.id, aRevision),
    ]);
    assert.equal(wireField(edited, "activeRevisionId"), aRevision);
    assert.deepEqual(
      unchangedRevision,
      runningRevision,
      "editing the Agent changed its running revision configuration",
    );
    assert.deepEqual(
      unchangedGateway,
      aGateway,
      "editing the Agent replaced its running Gateway before redeploy",
    );
    await assertForwardedConnect(stack, unchangedGateway, http);
    const movedDeployment = await move(unchangedGateway.namespace, () =>
      deploy(a, "channel-proxy-move-deploy-a"),
    );
    assert.notEqual(
      movedDeployment.revisionId,
      aRevision,
      "proxy edit did not create a new revision",
    );
    await waitFor(
      "old HTTP proxy tunnels to retire",
      async () => ({ done: http.active() === 0 }),
      minute,
    );
    const movedGateway = await movedDeployment.readGateway();
    await assertForwardedConnect(stack, movedGateway, https);

    const workspaceEdit = `<!-- First Agent Smoke before clearing proxy ${randomUUID()} -->\n`;
    log("Saving and checking Agent A's USER.md before clearing its proxy");
    await checkCodexWorkspaceFile(stack, a.agent, workspaceEdit, { write: true });

    await stack.api("PATCH", base, { networkProxy: null });
    const aSocketsBeforeClear = await socketCount("A");
    const proxiesBeforeClear = proxyCounts(proxies);
    const directDeployment = await smokeStep("channel-proxy-clear-deploy", () =>
      deploy(a, "channel-proxy-clear-deploy-a"),
    );
    assert.notEqual(
      directDeployment.revisionId,
      movedDeployment.revisionId,
      "clearing Agent A's proxy did not create a new revision",
    );
    await waitSocket("A", aSocketsBeforeClear);
    assert.deepEqual(
      proxyCounts(proxies),
      proxiesBeforeClear,
      "cleared selection contacted an upstream proxy",
    );
    const directGateway = await directDeployment.readGateway();
    assert.equal(
      await rawConnect(stack, directGateway, "slack.com:443"),
      200,
      "cleared selection did not restore managed direct routing",
    );
    assert.deepEqual(
      proxyCounts(proxies),
      proxiesBeforeClear,
      "cleared selection contacted an upstream proxy during the direct CONNECT check",
    );
    log("Checking Agent A's saved USER.md after clearing its proxy");
    await checkCodexWorkspaceFile(stack, a.agent, workspaceEdit);

    const badCredential = await grantSource(stack, a, bad.authorization, "a-bad-cert");
    await stack.api("PATCH", base, {
      networkProxy: { url: bad.url, credentialSourceId: badCredential.id },
    });
    const badDeployment = await smokeStep("channel-proxy-tls-control-deploy", () =>
      deploy(a, "channel-proxy-tls-control-deploy-a"),
    );
    const badGateway = await badDeployment.readGateway();
    assert.equal(
      await rawConnect(stack, badGateway, "slack.com:443"),
      503,
      "wrong-host proxy certificate did not fail closed",
    );
    assert.equal(
      bad.observations.length,
      0,
      "credential-bearing CONNECT reached a wrong-host proxy",
    );
    bad.replaceCertificate(untrusted);
    assert.equal(
      await rawConnect(stack, badGateway, "slack.com:443"),
      503,
      "untrusted proxy certificate did not fail closed",
    );
    assert.equal(
      bad.observations.length,
      0,
      "credential-bearing CONNECT reached an untrusted proxy",
    );

    // Restore trust on the same endpoint and verify the existing revision can use it.
    bad.replaceCertificate(material);
    await assertForwardedConnect(stack, badGateway, bad);
    log(
      "controlled channel proxy: two dedicated Agents, HTTP/HTTPS private CA, policy denials, OCC isolation, 407 recovery, same-Source rotation on redeploy, combined Slack and Teams behind a proxy, revision edit/clear, wrong-host/untrusted TLS refusal and trusted recovery, credential containment passed",
    );
  } catch (error) {
    scenarioError = error;
    scenarioFailed = true;
  }
  const failures: unknown[] = [];
  const stops = await Promise.allSettled(admissions.map(({ agent }) => stopAgent(stack, agent)));
  for (const result of stops) {
    if (result.status === "rejected") {
      failures.push(result.reason);
    }
  }
  const remaining = await Promise.allSettled(
    admissions.map(({ agent }) => agentPods(stack, agent.id, { includeTerminating: true })),
  );
  const shutdown = remaining.every(
    (result) =>
      result.status === "fulfilled" &&
      result.value.every(
        (pod) => pod.metadata.labels?.["openclaw.dev/workload-role"] !== "gateway",
      ),
  );
  for (const result of remaining) {
    if (result.status === "rejected") {
      failures.push(result.reason);
    }
  }
  if (shutdown) {
    const deliveryCopies = await Promise.allSettled(
      admissions.map(async ({ agent }) => {
        const namespace = gatewayNamespaces.get(agent.id);
        if (namespace === undefined) {
          return;
        }
        const { stdout } = await kubectl(stack, [
          "-n",
          namespace,
          "get",
          "secrets",
          "-l",
          `openclaw.dev/agent=${agent.id}`,
          "-o",
          "name",
        ]);
        assert.ok(
          !stdout.split("\n").some((name) => name.startsWith("secret/gateway-secrets-")),
          "stopping an Agent must remove its Gateway revision delivery copies",
        );
      }),
    );
    for (const result of deliveryCopies) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
    const closes = await Promise.allSettled(proxies.map((proxy) => proxy.close()));
    for (const result of closes) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
  } else {
    failures.push(
      new Error("Gateway shutdown could not be verified; proxy services were left running"),
    );
    for (const proxy of proxies) {
      proxy.unref();
    }
  }
  if (scenarioFailed) {
    if (failures.length > 0) {
      log(
        `controlled channel proxy cleanup had ${failures.length} failure(s); preserving the scenario error`,
      );
    }
    throw scenarioError;
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "controlled channel proxy cleanup failed");
  }
}
