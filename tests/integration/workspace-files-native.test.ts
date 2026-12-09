import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { get } from "node:https";
import { createConnection, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WorkspaceNativeProbeInput } from "../fixtures/gateway-routing/workspace-native-probe.ts";
import type { WorkspaceNativeReuseAction } from "../fixtures/gateway-routing/workspace-native-reuse-probe.ts";
import type {
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
} from "../../packages/contracts/src/index.ts";
import { GATEWAY_RUNTIME_ENTRYPOINT } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { nodeProgramArguments } from "../../apps/controller/src/drivers/compute/node-program.ts";
import { cpuScaledImageTimeoutMs } from "../helpers/image-smoke-timeout.ts";
import { execute, runDocker } from "../helpers/runtime-image-docker.ts";
import { waitForContainerReady } from "../helpers/runtime-image-gateway-observations.ts";
import {
  createAdmittedRuntimeImageConfiguration,
  image,
} from "../helpers/runtime-image-startup.ts";
import { waitFor } from "../helpers/wait-for.ts";

const envoyImage = process.env.OCC_TEST_WORKSPACE_ENVOY_IMAGE;
const selected = image !== undefined || envoyImage !== undefined;
// The limit grows with the readiness wait below on runners with fewer CPUs.
const options = selected
  ? { timeout: cpuScaledImageTimeoutMs(180_000) }
  : { skip: "Set OCC_TEST_RUNTIME_IMAGE and OCC_TEST_WORKSPACE_ENVOY_IMAGE to prepared images." };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configurationRecord(
  value: OpenClawConfigurationValue | undefined,
): OpenClawConfigurationDocument {
  assert.ok(isRecord(value), "Expected a configuration object.");
  return value;
}

function networkSubnet(output: string): string {
  const networks: unknown = JSON.parse(output);
  assert.ok(Array.isArray(networks));
  const network: unknown = networks[0];
  assert.ok(isRecord(network));
  assert.ok(isRecord(network.IPAM));
  assert.ok(Array.isArray(network.IPAM.Config));
  const subnet: unknown = network.IPAM.Config[0];
  assert.ok(isRecord(subnet));
  assert.ok(typeof subnet.Subnet === "string");
  return subnet.Subnet;
}

function envoyConfiguration() {
  return {
    static_resources: {
      listeners: [
        {
          name: "workspace-wss",
          address: { socket_address: { address: "0.0.0.0", port_value: 8443 } },
          filter_chains: [
            {
              transport_socket: {
                name: "envoy.transport_sockets.tls",
                typed_config: {
                  "@type":
                    "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext",
                  common_tls_context: {
                    tls_certificates: [
                      {
                        certificate_chain: { filename: "/etc/envoy/cert.pem" },
                        private_key: { filename: "/etc/envoy/key.pem" },
                      },
                    ],
                  },
                },
              },
              filters: [
                {
                  name: "envoy.filters.network.http_connection_manager",
                  typed_config: {
                    "@type":
                      "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
                    stat_prefix: "workspace",
                    upgrade_configs: [{ upgrade_type: "websocket" }],
                    route_config: {
                      name: "native-route",
                      virtual_hosts: [
                        {
                          name: "native",
                          domains: ["*"],
                          routes: [
                            { match: { prefix: "/" }, route: { cluster: "native", timeout: "0s" } },
                          ],
                          request_headers_to_add: Object.entries({
                            "x-forwarded-for": "203.0.113.10",
                            "x-real-ip": "203.0.113.10",
                            "x-forwarded-proto": "https",
                            "x-forwarded-host": "localhost",
                          }).map(([key, value]) => ({
                            header: { key, value },
                            append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
                          })),
                        },
                      ],
                    },
                    http_filters: [
                      {
                        name: "envoy.filters.http.router",
                        typed_config: {
                          "@type":
                            "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router",
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
      clusters: [
        {
          name: "native",
          connect_timeout: "2s",
          type: "STRICT_DNS",
          dns_refresh_rate: "0.1s",
          load_assignment: {
            cluster_name: "native",
            endpoints: [
              {
                lb_endpoints: [
                  {
                    endpoint: {
                      address: {
                        socket_address: { address: "workspace-native", port_value: 18800 },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  };
}

test(
  "native workspace files follow a sole roster through OCC and preserve explicit targets and grants",
  options,
  async (t) => {
    assert.ok(image, "OCC_TEST_RUNTIME_IMAGE is required when native workspace proof is selected.");
    assert.ok(envoyImage, "OCC_TEST_WORKSPACE_ENVOY_IMAGE must identify a prepared Envoy image.");
    const directory = await mkdtemp(join(tmpdir(), "oce-native-workspace-"));
    const owner = `oce-native-workspace-${randomUUID()}`;
    const network = `${owner}-network`;
    const native = `${owner}-gateway`;
    const envoy = `${owner}-envoy`;
    const containers = new Set<string>();
    t.after(async () => {
      for (const name of containers) {
        await runDocker(["rm", "--force", "--volumes", name]);
      }
      await runDocker(["network", "rm", network]);
      await rm(directory, { recursive: true, force: true });
    });
    await runDocker(["network", "create", "--label", `oce.workspace-proof=${owner}`, network]);
    const subnet = networkSubnet((await runDocker(["network", "inspect", network])).stdout);
    await execute("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      join(directory, "key.pem"),
      "-out",
      join(directory, "cert.pem"),
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    // The host directory stays private; only these owned leaf files enter containers.
    await chmod(join(directory, "key.pem"), 0o644);
    await writeFile(join(directory, "envoy.json"), JSON.stringify(envoyConfiguration()));
    const mounts = (files: readonly string[], target: string) =>
      files.flatMap((file) => [
        "--mount",
        `type=bind,src=${join(directory, file)},dst=${target}/${file},readonly`,
      ]);
    await runDocker([
      "run",
      "--detach",
      "--pull=never",
      "--name",
      envoy,
      "--label",
      `oce.workspace-proof=${owner}`,
      "--network",
      network,
      "--publish",
      "127.0.0.1::8443",
      "--user",
      "1000:1000",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:uid=1000,gid=1000,mode=1777",
      ...mounts(["envoy.json", "cert.pem", "key.pem"], "/etc/envoy"),
      envoyImage,
      "-c",
      "/etc/envoy/envoy.json",
      "--log-level",
      "error",
      "--concurrency",
      "1",
    ]);
    containers.add(envoy);
    const port = Number(
      (await runDocker(["port", envoy, "8443/tcp"])).stdout.trim().split(":").at(-1),
    );
    const ca = await readFile(join(directory, "cert.pem"));
    const cases = [
      {
        entries: { researcher: { workspace: "/home/node/workspace" } },
        explicitAgentId: "researcher",
      },
      { entries: { main: { workspace: "/home/node/workspace" } } },
      {
        ownership: "explicit",
        entries: {
          helper: { workspace: "/home/node/helper-workspace" },
          main: { workspace: "/home/node/workspace" },
        },
      },
    ];
    for (const [index, roster] of cases.entries()) {
      const configuration = {
        ...structuredClone(createAdmittedRuntimeImageConfiguration("openclaw")),
      };
      // Background memory indexing is separate from the file API's no-turn guarantee.
      configuration.memory = { search: { enabled: false } };
      const { explicitAgentId, ...agents } = roster;
      const agentsConfiguration = { ...configurationRecord(configuration.agents), ...agents };
      configuration.agents = agentsConfiguration;
      configuration.gateway = {
        ...configurationRecord(configuration.gateway),
        bind: "lan",
        trustedProxies: [subnet],
        allowRealIpFallback: true,
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-api-key",
            allowUsers: ["proof-admin", "proof-read", "proof-write"],
            requiredHeaders: [],
            allowLoopback: true,
            deviceAutoApprove: { enabled: true, scopes: [] },
          },
          identityScopes: {
            "proof-admin": ["operator.admin"],
            "proof-read": ["operator.read"],
            "proof-write": ["operator.write"],
          },
        },
      };
      const models = configurationRecord(configuration.models);
      const providers = configurationRecord(models.providers);
      const openai = configurationRecord(providers.openai);
      configuration.models = {
        ...models,
        providers: {
          ...providers,
          openai: { ...openai, baseUrl: "http://127.0.0.1:18880/v1", apiKey: randomUUID() },
        },
      };
      await writeFile(join(directory, "config.json"), JSON.stringify(configuration));
      await writeFile(join(directory, "api-key"), "proof-admin", { mode: 0o600 });
      const provider = `let modelCalls=0;require("node:http").createServer((q,r)=>{if(q.method==="POST")modelCalls++;r.end(JSON.stringify(q.url==="/counter"?{modelCalls}:{data:[]}));}).listen(18880,"127.0.0.1");\n`;
      await runDocker([
        "run",
        "--detach",
        "--pull=never",
        "--name",
        native,
        "--label",
        `oce.workspace-proof=${owner}`,
        "--network",
        network,
        "--network-alias",
        "workspace-native",
        "--user",
        "1000:1000",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--tmpfs",
        "/home/node:uid=1000,gid=1000,mode=700",
        "--tmpfs",
        "/tmp:uid=1000,gid=1000,mode=1777",
        ...mounts(["config.json"], "/etc/openclaw"),
        "--env",
        "HOME=/home/node",
        "--env",
        "OPENCLAW_STATE_DIR=/home/node/.openclaw",
        "--env",
        "OPENCLAW_CONFIG_PATH=/etc/openclaw/config.json",
        "--env",
        "OPENCLAW_GATEWAY_PORT=18800",
        "--env",
        "OPENCLAW_NO_AUTO_UPDATE=1",
        "--entrypoint",
        "node",
        image,
        "-e",
        ...nodeProgramArguments(provider + GATEWAY_RUNTIME_ENTRYPOINT),
      ]);
      containers.add(native);
      try {
        // One docker exec polls /readyz (see waitForContainerReady): a Node start per
        // attempt competes for CPUs with the lane's other files, which start runtimes
        // at the same time (finding 2460). The 75 s base keeps the former limit of
        // 60 attempts of about 1.25 s each, and grows on runners with fewer CPUs.
        const timeoutMs = cpuScaledImageTimeoutMs(75_000);
        const deadline = Date.now() + timeoutMs;
        await waitForContainerReady(native, {
          label: "Actual native Gateway",
          request:
            '() => fetch("http://127.0.0.1:18800/readyz",{signal:AbortSignal.timeout(5000)}).then(r=>r.status)',
          timeoutMs,
        });
        // Envoy can still be resolving the Gateway after its local /readyz turns green.
        // Check the route the probes use before the first write. Never retry the write.
        await waitFor(
          "Gateway readiness through Envoy",
          async () => {
            const remaining = deadline - Date.now();
            assert.ok(remaining > 0, "Gateway did not become reachable through Envoy in time");
            const status = await new Promise<number | undefined>((resolve, reject) => {
              get(
                `https://127.0.0.1:${port}/readyz`,
                { ca, agent: false, signal: AbortSignal.timeout(remaining) },
                (response) => {
                  response.resume();
                  resolve(response.statusCode);
                },
              ).on("error", reject);
            });
            if (status === 503) {
              return undefined;
            }
            assert.equal(status, 200, "Unexpected Gateway readiness response through Envoy");
            return status;
          },
          { timeoutMs: deadline - Date.now(), intervalMs: 250 },
        );
        await mkdir(join(directory, "client-home"), { recursive: true });
        if (index === 0) {
          // The same packaged Gateway and Envoy verify OCC's cron HTTP wrapper without a model turn.
          await execute(process.execPath, ["tests/fixtures/gateway-routing/cron-native-probe.ts"], {
            env: {
              PATH: process.env.PATH,
              HOME: join(directory, "client-home"),
              NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
              OCC_WORKSPACE_PROOF_KEY_PATH: join(directory, "api-key"),
              OCC_WORKSPACE_PROOF_ENDPOINT: `wss://127.0.0.1:${port}`,
            },
            timeout: 60_000,
          });
        }
        const content = `Owned native workspace ${index}: exact text.\n`;
        const deniedWrites: WorkspaceNativeProbeInput["deniedWrite"][] = [
          {
            identity: "proof-read",
            content: `Rejected read-only replacement ${index}.\n`,
          },
          {
            identity: "proof-write",
            content: `Rejected write-only replacement ${index}.\n`,
          },
        ];
        for (const deniedWrite of deniedWrites) {
          await writeFile(join(directory, "api-key"), "proof-admin");
          // A fresh Node process loads only this test CA before the production WSS client starts.
          const child = execute(
            process.execPath,
            ["tests/fixtures/gateway-routing/workspace-native-probe.ts"],
            {
              env: {
                PATH: process.env.PATH,
                HOME: join(directory, "client-home"),
                NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
                OCC_WORKSPACE_PROOF_KEY_PATH: join(directory, "api-key"),
                OCC_WORKSPACE_PROOF_ENDPOINT: `wss://127.0.0.1:${port}`,
              },
              timeout: 60_000,
            },
          );
          assert.ok(child.child.stdin);
          const input: WorkspaceNativeProbeInput = {
            agents: agentsConfiguration,
            ...(explicitAgentId === undefined ? {} : { explicitAgentId }),
            content,
            deniedWrite,
          };
          child.child.stdin.end(JSON.stringify(input));
          const result = await child;
          assert.deepEqual(JSON.parse(result.stdout), {
            apiWrite: 200,
            apiRead: 200,
            scopeControls: true,
            deniedIdentity: deniedWrite.identity,
          });
          // Inspect actual native disk after each denial, before another admin PUT
          // can reset it. No fixture returns file RPC answers.
          const stored = await runDocker([
            "exec",
            native,
            "node",
            "-e",
            `process.stdout.write(require("node:fs").readFileSync("/home/node/workspace/USER.md","utf8"));`,
          ]);
          assert.equal(
            stored.stdout,
            content,
            `Native file changed after ${deniedWrite.identity} PUT`,
          );
        }
        const counter = await runDocker([
          "exec",
          native,
          "node",
          "-e",
          `fetch("http://127.0.0.1:18880/counter").then(r=>r.json()).then(v=>console.log(v.modelCalls));`,
        ]);
        assert.equal(counter.stdout.trim(), "0");
        t.diagnostic(
          JSON.stringify({ roster: index, apiRoundTrip: true, diskReadback: true, modelCalls: 0 }),
        );
      } finally {
        await runDocker(["rm", "--force", "--volumes", native]);
        containers.delete(native);
      }
    }
  },
);

function buildApiKeyAuthLds(keys: readonly { readonly key: string; readonly client: string }[]) {
  return {
    version_info: String(Date.now()),
    resources: [
      {
        "@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
        name: "workspace-wss",
        address: { socket_address: { address: "0.0.0.0", port_value: 8443 } },
        filter_chains: [
          {
            transport_socket: {
              name: "envoy.transport_sockets.tls",
              typed_config: {
                "@type":
                  "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext",
                common_tls_context: {
                  tls_certificates: [
                    {
                      certificate_chain: { filename: "/etc/envoy/cert.pem" },
                      private_key: { filename: "/etc/envoy/key.pem" },
                    },
                  ],
                },
              },
            },
            filters: [
              {
                name: "envoy.filters.network.http_connection_manager",
                typed_config: {
                  "@type":
                    "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
                  stat_prefix: "workspace",
                  upgrade_configs: [{ upgrade_type: "websocket" }],
                  route_config: {
                    name: "native-route",
                    virtual_hosts: [
                      {
                        name: "native",
                        domains: ["*"],
                        routes: [
                          { match: { prefix: "/" }, route: { cluster: "native", timeout: "0s" } },
                        ],
                        request_headers_to_add: Object.entries({
                          "x-occ-identity": "occ-workspace-files",
                          "x-forwarded-for": "203.0.113.10",
                          "x-real-ip": "203.0.113.10",
                          "x-forwarded-proto": "https",
                          "x-forwarded-host": "localhost",
                        }).map(([key, value]) => ({
                          header: { key, value },
                          append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
                        })),
                      },
                    ],
                  },
                  http_filters: [
                    {
                      name: "envoy.filters.http.api_key_auth",
                      typed_config: {
                        "@type":
                          "type.googleapis.com/envoy.extensions.filters.http.api_key_auth.v3.ApiKeyAuth",
                        credentials: keys,
                        key_sources: [{ header: "x-api-key" }],
                        forwarding: { header: "x-occ-client-id", hide_credentials: true },
                      },
                    },
                    {
                      name: "envoy.filters.http.router",
                      typed_config: {
                        "@type":
                          "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router",
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function buildApiKeyAuthEnvoyBootstrap() {
  return {
    node: { id: "workspace-reuse-proof", cluster: "workspace-reuse-proof" },
    admin: { address: { socket_address: { address: "0.0.0.0", port_value: 9901 } } },
    dynamic_resources: {
      lds_config: {
        resource_api_version: "V3",
        path_config_source: {
          path: "/etc/envoy/lds/lds.json",
          watched_directory: { path: "/etc/envoy/lds" },
        },
      },
    },
    static_resources: {
      clusters: [
        {
          name: "native",
          connect_timeout: "2s",
          type: "STRICT_DNS",
          dns_refresh_rate: "0.1s",
          load_assignment: {
            cluster_name: "native",
            endpoints: [
              {
                lb_endpoints: [
                  {
                    endpoint: {
                      address: {
                        socket_address: { address: "workspace-native", port_value: 18800 },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  };
}

async function fetchEnvoyStats(adminPort: number): Promise<Record<string, number>> {
  const raw = await new Promise<string>((resolve, reject) => {
    httpGet(
      `http://127.0.0.1:${adminPort}/stats?filter=http\\.workspace\\.(downstream_rq_1xx|downstream_rq_4xx)|listener_manager\\.lds\\.update_success`,
      (response) => {
        let data = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          data += chunk;
        });
        response.on("end", () => resolve(data));
      },
    ).on("error", reject);
  });
  const out: Record<string, number> = {};
  for (const line of raw.split("\n")) {
    const separator = line.indexOf(": ");
    if (separator > 0) {
      const value = Number(line.slice(separator + 2));
      if (!Number.isNaN(value)) {
        out[line.slice(0, separator)] = value;
      }
    }
  }
  return out;
}

async function atomicWriteJson(directory: string, filename: string, value: unknown): Promise<void> {
  const temporary = join(directory, `.${filename}.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(value));
  await chmod(temporary, 0o644);
  await rename(temporary, join(directory, filename));
}

async function startTlsPassthroughRelay(targetPort: number) {
  const connections = new Set<{ readonly client: Socket; readonly upstream: Socket }>();
  let armedDelayMs: number | undefined;
  const server = createNetServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
    const pair = { client, upstream };
    connections.add(pair);
    let dropScheduled = false;
    client.on("data", (chunk) => {
      upstream.write(chunk);
      if (armedDelayMs !== undefined && !dropScheduled) {
        dropScheduled = true;
        const delay = armedDelayMs;
        armedDelayMs = undefined;
        // Let the dispatched write reach Envoy/Gateway, withhold its reply, then reset.
        upstream.pause();
        if (delay === 0) {
          client.destroy();
          upstream.destroy();
        } else {
          setTimeout(() => {
            client.destroy();
            upstream.destroy();
          }, delay);
        }
      }
    });
    upstream.on("data", (chunk) => {
      if (!dropScheduled) {
        client.write(chunk);
      }
    });
    const cleanup = () => {
      connections.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("close", cleanup);
    client.on("error", cleanup);
    upstream.on("close", cleanup);
    upstream.on("error", cleanup);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    dropAll() {
      for (const pair of [...connections]) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
    },
    armDropAfterNextClientChunk(delayMs: number) {
      armedDelayMs = delayMs;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const pair of [...connections]) {
          pair.client.destroy();
          pair.upstream.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

test(
  "native workspace files reuse Envoy api_key_auth connections, recover reads, avoid write replay, and expire revoked keys",
  options,
  async (t) => {
    assert.ok(image, "OCC_TEST_RUNTIME_IMAGE is required when native workspace proof is selected.");
    assert.ok(envoyImage, "OCC_TEST_WORKSPACE_ENVOY_IMAGE must identify a prepared Envoy image.");
    const directory = await mkdtemp(join(tmpdir(), "oce-native-workspace-reuse-"));
    const ldsDirectory = join(directory, "lds");
    await mkdir(ldsDirectory, { recursive: true });
    await chmod(directory, 0o755);
    await chmod(ldsDirectory, 0o755);
    const owner = `oce-native-workspace-reuse-${randomUUID()}`;
    const network = `${owner}-network`;
    const native = `${owner}-gateway`;
    const envoy = `${owner}-envoy`;
    const containers = new Set<string>();
    const cleanups: Array<() => Promise<void>> = [];
    t.after(async () => {
      for (const cleanup of cleanups) {
        await cleanup();
      }
      for (const name of containers) {
        await runDocker(["rm", "--force", "--volumes", name]);
      }
      await runDocker(["network", "rm", network]);
      await rm(directory, { recursive: true, force: true });
    });

    await runDocker(["network", "create", "--label", `oce.workspace-proof=${owner}`, network]);
    const subnet = networkSubnet((await runDocker(["network", "inspect", network])).stdout);
    await execute("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      join(directory, "key.pem"),
      "-out",
      join(directory, "cert.pem"),
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    await chmod(join(directory, "key.pem"), 0o644);
    await chmod(join(directory, "cert.pem"), 0o644);
    await writeFile(join(directory, "envoy.json"), JSON.stringify(buildApiKeyAuthEnvoyBootstrap()));
    await chmod(join(directory, "envoy.json"), 0o644);
    await atomicWriteJson(
      ldsDirectory,
      "lds.json",
      buildApiKeyAuthLds([
        { key: "occ-proof-key-v1", client: "occ" },
        { key: "occ-proof-key-v2", client: "occ-next" },
      ]),
    );

    await runDocker([
      "run",
      "--detach",
      "--pull=never",
      "--name",
      envoy,
      "--label",
      `oce.workspace-proof=${owner}`,
      "--network",
      network,
      "--publish",
      "127.0.0.1::8443",
      "--publish",
      "127.0.0.1::9901",
      "--user",
      "1000:1000",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:uid=1000,gid=1000,mode=1777",
      "--mount",
      `type=bind,src=${join(directory, "envoy.json")},dst=/etc/envoy/envoy.json,readonly`,
      "--mount",
      `type=bind,src=${join(directory, "cert.pem")},dst=/etc/envoy/cert.pem,readonly`,
      "--mount",
      `type=bind,src=${join(directory, "key.pem")},dst=/etc/envoy/key.pem,readonly`,
      "--mount",
      `type=bind,src=${ldsDirectory},dst=/etc/envoy/lds,readonly`,
      envoyImage,
      "-c",
      "/etc/envoy/envoy.json",
      "--log-level",
      "error",
      "--concurrency",
      "1",
    ]);
    containers.add(envoy);
    const envoyPort = Number(
      (await runDocker(["port", envoy, "8443/tcp"])).stdout.trim().split(":").at(-1),
    );
    const adminPort = Number(
      (await runDocker(["port", envoy, "9901/tcp"])).stdout.trim().split(":").at(-1),
    );
    const ca = await readFile(join(directory, "cert.pem"));

    const configuration = {
      ...structuredClone(createAdmittedRuntimeImageConfiguration("openclaw")),
    };
    configuration.memory = { search: { enabled: false } };
    const agentsConfiguration = {
      ...configurationRecord(configuration.agents),
      entries: { main: { workspace: "/home/node/workspace" } },
    };
    configuration.agents = agentsConfiguration;
    configuration.gateway = {
      ...configurationRecord(configuration.gateway),
      bind: "lan",
      trustedProxies: [subnet],
      allowRealIpFallback: true,
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-occ-identity",
          allowUsers: ["occ-workspace-files"],
          requiredHeaders: [],
          allowLoopback: true,
          deviceAutoApprove: { enabled: true, scopes: [] },
        },
        identityScopes: {
          "occ-workspace-files": ["operator.admin"],
        },
      },
    };
    const models = configurationRecord(configuration.models);
    const providers = configurationRecord(models.providers);
    const openai = configurationRecord(providers.openai);
    configuration.models = {
      ...models,
      providers: {
        ...providers,
        openai: { ...openai, baseUrl: "http://127.0.0.1:18880/v1", apiKey: randomUUID() },
      },
    };
    await writeFile(join(directory, "config.json"), JSON.stringify(configuration));
    await chmod(join(directory, "config.json"), 0o644);
    const provider = `let modelCalls=0;require("node:http").createServer((q,r)=>{if(q.method==="POST")modelCalls++;r.end(JSON.stringify(q.url==="/counter"?{modelCalls}:{data:[]}));}).listen(18880,"127.0.0.1");\n`;
    await runDocker([
      "run",
      "--detach",
      "--pull=never",
      "--name",
      native,
      "--label",
      `oce.workspace-proof=${owner}`,
      "--network",
      network,
      "--network-alias",
      "workspace-native",
      "--user",
      "1000:1000",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/home/node:uid=1000,gid=1000,mode=700",
      "--tmpfs",
      "/tmp:uid=1000,gid=1000,mode=1777",
      "--mount",
      `type=bind,src=${join(directory, "config.json")},dst=/etc/openclaw/config.json,readonly`,
      "--env",
      "HOME=/home/node",
      "--env",
      "OPENCLAW_STATE_DIR=/home/node/.openclaw",
      "--env",
      "OPENCLAW_CONFIG_PATH=/etc/openclaw/config.json",
      "--env",
      "OPENCLAW_GATEWAY_PORT=18800",
      "--env",
      "OPENCLAW_NO_AUTO_UPDATE=1",
      "--entrypoint",
      "node",
      image,
      "-e",
      ...nodeProgramArguments(provider + GATEWAY_RUNTIME_ENTRYPOINT),
    ]);
    containers.add(native);

    const timeoutMs = cpuScaledImageTimeoutMs(75_000);
    const deadline = Date.now() + timeoutMs;
    await waitForContainerReady(native, {
      label: "Actual native Gateway",
      request:
        '() => fetch("http://127.0.0.1:18800/readyz",{signal:AbortSignal.timeout(5000)}).then(r=>r.status)',
      timeoutMs,
    });
    const probeEnvoyStatus = (apiKey: string, remainingMs: number) =>
      new Promise<number | undefined>((resolve, reject) => {
        get(
          `https://127.0.0.1:${envoyPort}/readyz`,
          {
            ca,
            agent: false,
            headers: { "x-api-key": apiKey },
            signal: AbortSignal.timeout(remainingMs),
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        ).on("error", reject);
      });
    await waitFor(
      "Gateway readiness through Envoy api_key_auth",
      async () => {
        const remaining = deadline - Date.now();
        assert.ok(remaining > 0, "Gateway did not become reachable through Envoy in time");
        const status = await probeEnvoyStatus("occ-proof-key-v1", remaining);
        return status === 200 ? status : undefined;
      },
      { timeoutMs: deadline - Date.now(), intervalMs: 250 },
    );
    assert.equal(await probeEnvoyStatus("occ-proof-key-wrong", 5_000), 401);

    const relay = await startTlsPassthroughRelay(envoyPort);
    cleanups.push(() => relay.close());
    const controlHandlers: Record<
      WorkspaceNativeReuseAction,
      () => Promise<Record<string, unknown>>
    > = {
      stats: async () => ({ stats: await fetchEnvoyStats(adminPort) }),
      "arm-drop-read": async () => {
        relay.armDropAfterNextClientChunk(0);
        return { ok: true };
      },
      "arm-drop-write": async () => {
        relay.armDropAfterNextClientChunk(250);
        return { ok: true };
      },
      disk: async () => {
        const stored = await runDocker([
          "exec",
          native,
          "node",
          "-e",
          `process.stdout.write(require("node:fs").readFileSync("/home/node/workspace/USER.md","utf8"));`,
        ]);
        return { content: stored.stdout };
      },
      "revoke-k1-in-envoy": async () => {
        const before =
          (await fetchEnvoyStats(adminPort))["listener_manager.lds.update_success"] ?? 0;
        await atomicWriteJson(
          ldsDirectory,
          "lds.json",
          buildApiKeyAuthLds([
            { key: "occ-proof-key-v2", client: "occ-next" },
            { key: "occ-proof-key-v3", client: "occ-final" },
          ]),
        );
        await waitFor(
          "Envoy LDS api_key_auth reload (revoke k1)",
          async () => {
            const after =
              (await fetchEnvoyStats(adminPort))["listener_manager.lds.update_success"] ?? 0;
            return after > before ? after : undefined;
          },
          { timeoutMs: 10_000, intervalMs: 100 },
        );
        await waitFor(
          "Envoy rejecting revoked k1 on fresh request",
          async () =>
            (await probeEnvoyStatus("occ-proof-key-v1", 2_000)) === 401 ? 401 : undefined,
          { timeoutMs: 5_000, intervalMs: 100 },
        );
        return { ok: true };
      },
      "revoke-k2-in-envoy": async () => {
        const before =
          (await fetchEnvoyStats(adminPort))["listener_manager.lds.update_success"] ?? 0;
        await atomicWriteJson(
          ldsDirectory,
          "lds.json",
          buildApiKeyAuthLds([{ key: "occ-proof-key-v3", client: "occ-final" }]),
        );
        await waitFor(
          "Envoy LDS api_key_auth reload (revoke k2)",
          async () => {
            const after =
              (await fetchEnvoyStats(adminPort))["listener_manager.lds.update_success"] ?? 0;
            return after > before ? after : undefined;
          },
          { timeoutMs: 10_000, intervalMs: 100 },
        );
        await waitFor(
          "Envoy rejecting revoked k2 on fresh request",
          async () =>
            (await probeEnvoyStatus("occ-proof-key-v2", 2_000)) === 401 ? 401 : undefined,
          { timeoutMs: 5_000, intervalMs: 100 },
        );
        return { ok: true };
      },
    };

    const keyPath = join(directory, "api-key");
    await writeFile(keyPath, "occ-proof-key-v1", { mode: 0o600 });
    await mkdir(join(directory, "client-home"), { recursive: true });

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["tests/fixtures/gateway-routing/workspace-native-reuse-probe.ts"],
        {
          stdio: ["ignore", "pipe", "pipe", "ipc"],
          env: {
            PATH: process.env.PATH,
            HOME: join(directory, "client-home"),
            NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
            OCC_WORKSPACE_PROOF_KEY_PATH: keyPath,
            OCC_WORKSPACE_PROOF_ENDPOINT: `wss://127.0.0.1:${relay.port}`,
            OCC_WORKSPACE_PROOF_AGENTS_JSON: JSON.stringify(agentsConfiguration),
          },
        },
      );
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`workspace-native-reuse-probe timed out after 120s\n${err}`));
      }, 120_000);
      timer.unref?.();
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        out += chunk;
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        err += chunk;
      });
      child.on("message", (message: unknown) => {
        if (
          !isRecord(message) ||
          typeof message.id !== "number" ||
          typeof message.action !== "string"
        ) {
          return;
        }
        const { id, action } = message;
        const handler = Object.hasOwn(controlHandlers, action)
          ? controlHandlers[action as WorkspaceNativeReuseAction]
          : undefined;
        void (async () => {
          if (handler === undefined) {
            child.send({ id, ok: false });
            return;
          }
          try {
            const payload = await handler();
            if (child.connected) {
              child.send({ id, ok: true, payload });
            }
          } catch {
            if (child.connected) {
              child.send({ id, ok: false });
            }
          }
        })();
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve(out);
        } else {
          reject(
            new Error(
              `workspace-native-reuse-probe exited with code=${code} signal=${signal}\n${err}`,
            ),
          );
        }
      });
    });
    assert.deepEqual(JSON.parse(stdout), {
      steadyStateUpgrades: 1,
      recoveredReadUpgrades: 2,
      writeDropStatus: 503,
      writeDropCode: "UNKNOWN_OUTCOME",
      writeDropUpgrades: 2,
      rotatedRead: 200,
      invalidKeyRead: 503,
      warmAfterRevokeIdle: 200,
      idleExpiredAfterRevoke: 503,
      warmAfterRevokeActive: 200,
      activeExpiredAfterRevoke: 503,
    });
    const counter = await runDocker([
      "exec",
      native,
      "node",
      "-e",
      `fetch("http://127.0.0.1:18880/counter").then(r=>r.json()).then(v=>console.log(v.modelCalls));`,
    ]);
    assert.equal(counter.stdout.trim(), "0");
    t.diagnostic(JSON.stringify({ apiKeyAuthReuseProof: true, modelCalls: 0 }));
  },
);
