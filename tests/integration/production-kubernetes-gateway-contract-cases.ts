import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkServerIdentity, rootCertificates } from "node:tls";

import Type, { type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";

import {
  createKubernetesComputeDriver,
  PLUGIN_RUNTIME_STATUS_PORT,
  type KubernetesComputeDriverOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { ConfigurationValidationError } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { conformanceKubernetesOptions } from "../helpers/kubernetes-compute.ts";
import { loadYaml, yamlMapping } from "../helpers/kubernetes-yaml.ts";
import {
  parseProductionChart,
  productionValues,
  renderExecutionChart,
  renderProductionChart,
} from "../helpers/production-chart.ts";
import {
  gatewayRoutingValues,
  gatewaySandboxValues,
  render,
  stringNameMessage,
  tooling,
  type ChartValues,
} from "../helpers/production-chart-network-fixture.ts";
import { findResource } from "../helpers/production-chart-resource.ts";
import { qaHybridRoutingValues } from "../helpers/qa-hybrid-routing.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const productionGatewayName = "oce-agent-gateways";
const namedResources = Type.Array(
  Type.Object({
    apiVersion: Type.String(),
    kind: Type.String(),
    metadata: Type.Object({ name: Type.String() }),
    spec: Type.Optional(Type.Unknown()),
  }),
);
type ChartResource = Static<typeof namedResources>[number];

const gatewaySpec = Type.Object({
  listeners: Type.Array(
    Type.Object({
      name: Type.String(),
      hostname: Type.Optional(Type.String()),
      tls: Type.Optional(
        Type.Object({ certificateRefs: Type.Array(Type.Object({ name: Type.String() })) }),
      ),
    }),
  ),
});
const leafCertificateSpec = Type.Object({
  isCA: Type.Optional(Type.Literal(false)),
  secretName: Type.String(),
  dnsNames: Type.Array(Type.String()),
  duration: Type.String(),
  renewBefore: Type.String(),
  issuerRef: Type.Object({
    name: Type.String(),
    kind: Type.String(),
    group: Type.String(),
  }),
});
const envoyProxySpec = Type.Object({
  provider: Type.Object({
    kubernetes: Type.Object({
      envoyDeployment: Type.Optional(Type.Unknown()),
      envoyService: Type.Object({ name: Type.String(), type: Type.String() }),
    }),
  }),
});
const deploymentSpec = Type.Object({
  template: Type.Object({
    spec: Type.Object({
      initContainers: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String(),
            env: Type.Optional(
              Type.Array(Type.Object({ name: Type.String(), value: Type.Optional(Type.String()) })),
            ),
          }),
        ),
      ),
      containers: Type.Array(
        Type.Object({
          name: Type.String(),
          env: Type.Array(
            Type.Object({ name: Type.String(), value: Type.Optional(Type.String()) }),
          ),
          volumeMounts: Type.Array(
            Type.Object({
              name: Type.String(),
              mountPath: Type.String(),
              readOnly: Type.Optional(Type.Boolean()),
            }),
          ),
        }),
      ),
      volumes: Type.Array(
        Type.Object({
          name: Type.String(),
          secret: Type.Optional(
            Type.Object({
              secretName: Type.String(),
              items: Type.Optional(
                Type.Array(Type.Object({ key: Type.String(), path: Type.String() })),
              ),
            }),
          ),
        }),
      ),
    }),
  }),
});
const loadedGatewayRouting = Type.Object({
  hostname: Type.Optional(Type.String()),
  envoyNamespace: Type.String(),
});

type TenantGatewayPortCase =
  | readonly [gatewayPort: number, sandbox: boolean, refused: true, message: string]
  | readonly [gatewayPort: number, sandbox: boolean, refused: false];

type ExternalGatewayTrustCase = {
  externalGatewayRoutingValues: ChartValues;
  serviceName: string;
  rootSecret: string;
};

async function resources(stdout: string): Promise<ChartResource[]> {
  const decoded: unknown = await parseProductionChart(stdout);
  assert.ok(Check(namedResources, decoded), "Expected named Kubernetes resources from Helm");
  return decoded;
}

function yamlRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || value === undefined) {
    throw new TypeError("Cannot read a field from a null Helm value");
  }
  return asRecord(value);
}

async function firstResource(stdout: string, kind: string, name?: string) {
  const object = (await parseProductionChart(stdout)).find((document) => {
    const resource = yamlRecord(document);
    return (
      resource?.kind === kind &&
      (name === undefined || yamlRecord(resource.metadata)?.name === name)
    );
  });
  return asRecord(object);
}

function resourceSpec<S extends TSchema>(
  objects: readonly ChartResource[],
  kind: string,
  name: string,
  schema: S,
): Static<S> {
  const resource = findResource(objects, kind, name);
  assert.ok(resource, `Expected Helm to render ${kind}/${name}`);
  assert.ok(Check(schema, resource.spec), `Unexpected spec in ${kind}/${name}`);
  return resource.spec;
}

function httpsListener(objects: readonly ChartResource[], gatewayName: string) {
  const listener = resourceSpec(objects, "Gateway", gatewayName, gatewaySpec).listeners.find(
    ({ name }) => name === "https",
  );
  assert.ok(listener, `Expected the https listener on Gateway/${gatewayName}`);
  return listener;
}

function helmRefusal(...messages: readonly string[]) {
  return (error: unknown): boolean => {
    const failure = asRecord(error);
    const stderr = failure?.stderr;
    return (
      typeof failure?.code === "number" &&
      failure.code !== 0 &&
      typeof stderr === "string" &&
      messages.every((message) => stderr.includes(message))
    );
  };
}

function configurationFailure(
  error: unknown,
  path: string,
  message: RegExp,
): asserts error is ConfigurationValidationError {
  assert.ok(error instanceof ConfigurationValidationError);
  const detail = error.error.details[0];
  assert.ok(detail, `Expected a configuration error at ${path}`);
  assert.equal(detail.path, path);
  assert.equal(detail.code, "INVALID_FORMAT");
  assert.ok(typeof detail.message === "string", `Expected a message at ${path}`);
  assert.match(detail.message, message);
}

export function registerTenantGatewayPortCase(): void {
  test(
    "the chart refuses tenant Gateway ports Compute refuses for the runtime status port",
    tooling,
    async () => {
      const compute = (gatewayPort: number, sandbox: boolean) => {
        const options: KubernetesComputeDriverOptions = conformanceKubernetesOptions({
          gatewayTrustedProxyCidrs: ["10.0.0.0/8"],
          runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
        });
        // Routed Compute takes no direct gateway clients.
        const { gatewayClients, ...network } = options.network;
        return createKubernetesComputeDriver({
          ...options,
          network: { ...network, gatewayPort },
          gatewayRouting: {
            gatewayName: productionGatewayName,
            gatewayNamespace: "openclaw-system",
            envoyNamespace: "envoy-gateway-system",
            ...(sandbox
              ? {
                  public: {
                    domains: [{ purpose: "sandbox", hostname: "*.previews.example.test" }],
                  },
                }
              : {}),
          },
        });
      };
      // tenantGatewayPort must equal Compute's network.gatewayPort, so Helm refuses exactly
      // what controller startup refuses instead of installing a controller that cannot start.
      const cases: readonly TenantGatewayPortCase[] = [
        [
          PLUGIN_RUNTIME_STATUS_PORT,
          false,
          true,
          `Gateway port cannot use the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}.`,
        ],
        [
          PLUGIN_RUNTIME_STATUS_PORT,
          true,
          true,
          `Gateway port cannot use the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}.`,
        ],
        [
          PLUGIN_RUNTIME_STATUS_PORT - 1,
          true,
          true,
          `Gateway sandbox port cannot use the reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}.`,
        ],
        [PLUGIN_RUNTIME_STATUS_PORT - 1, false, false],
        [PLUGIN_RUNTIME_STATUS_PORT + 1, true, false],
        [8080, true, false],
      ];
      for (const [gatewayPort, sandbox, refused, message] of cases) {
        const row = JSON.stringify({ gatewayPort, sandbox });
        const chartValues = {
          ...(sandbox ? gatewaySandboxValues : gatewayRoutingValues),
          "gatewayRouting.tenantGatewayPort": String(gatewayPort),
        };
        if (refused) {
          assert.throws(
            () => compute(gatewayPort, sandbox),
            (error: unknown) => {
              assert.ok(error instanceof ConfigurationValidationError);
              assert.deepEqual(error.error.details, [
                { path: "/network/gatewayPort", code: "INVALID_VALUE", message },
              ]);
              return true;
            },
            row,
          );
          await assert.rejects(
            render(chartValues),
            helmRefusal(
              "gatewayRouting.tenantGatewayPort",
              `reserved runtime status port ${PLUGIN_RUNTIME_STATUS_PORT}`,
            ),
            row,
          );
        } else {
          assert.doesNotThrow(() => compute(gatewayPort, sandbox), row);
          await render(chartValues);
        }
      }
    },
  );
}

export function registerProductionGatewayHostnameCase(sandboxValues: ChartValues): void {
  test(
    "production Helm custom Gateway hostname follows the loaded Compute contract",
    tooling,
    async (t) => {
      const { loadInstallationConfiguration } =
        await import("../../apps/controller/src/composition/installation-config.ts");
      const directory = await temporaryDirectory(t, "occ-control-hostname-");
      const source = await readFile(
        new URL("../../deploy/examples/production/installation.yaml", import.meta.url),
        "utf8",
      );
      const example = source.replace("<actual-proxy-source-cidr>", "192.0.2.10/32");
      const external = loadYaml(example);
      const compute = yamlMapping(external, "drivers", "compute", "configuration");
      const externalRouting = {
        gatewayName: productionGatewayName,
        gatewayNamespace: "openclaw-system",
        envoyNamespace: "envoy-gateway-system",
      };
      // Node accepts PeerCertificate metadata for this identity check. Keep the
      // chart's rendered names as the only SANs and prevent common-name fallback.
      const [rootCertificate] = rootCertificates;
      assert.ok(rootCertificate);
      const peer = new X509Certificate(rootCertificate).toLegacyObject();
      const installationPath = join(directory, "installation.yaml");
      const load = (chart?: string) =>
        loadInstallationConfiguration({
          mode: "production",
          environment: {
            OCC_CONFIG_PATH: installationPath,
            OCC_CHART_GATEWAY_ROUTING: chart,
            OCC_AUTH_BASE_URL: "https://occ.example.invalid",
            OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.example.invalid",
          },
        });
      const invalid = [
        "192.168.1",
        "2130706433",
        "127.1",
        "0177.0.0.1",
        "0x7f000001",
        "0x7f.0.0.1",
        "0x",
        "0x.0.0.1",
        "1.2.3.4.5",
        "0.0.0.08",
        "api.0x10",
        "api.123",
        "999.1.2.3",
        "example.0x10",
        "Bad_Host",
        "proxy.example.test:443",
        "https://proxy.example.test",
        "proxy..example.test",
        `${"a".repeat(64)}.test`,
        `${"a".repeat(63)}.${"a".repeat(63)}.${"a".repeat(63)}.${"a".repeat(62)}`,
      ];
      // An external Gateway can serve IP SANs. The Helm certificate requests DNS SANs only.
      for (const hostname of ["192.168.1.1", "192.0.2.1", "0.0.0.0", "255.255.255.255"]) {
        compute.gatewayRouting = { ...externalRouting, hostname };
        await writeFile(installationPath, JSON.stringify(external));
        assert.ok(await load());
        await assert.rejects(
          render({ ...gatewayRoutingValues, "gatewayRouting.private.hostname": hostname }),
          helmRefusal("gatewayRouting.private.hostname must be a DNS hostname"),
        );
      }
      const valid = [
        "0xdead.gateway.example.test",
        "proxy.example.test",
        `${"a".repeat(63)}.test`,
        `${"a".repeat(63)}.${"a".repeat(63)}.${"a".repeat(63)}.${"a".repeat(61)}`,
        "",
        undefined,
      ];
      for (const hostname of [...invalid, ...valid]) {
        // Invalid names cannot reach startup through Helm. Exercise the explicit
        // external Gateway path too, where Compute must reject them independently.
        const renderHostname = () =>
          render(gatewayRoutingValues, {
            strings: hostname === undefined ? {} : { "gatewayRouting.private.hostname": hostname },
          });
        if (hostname !== undefined && invalid.includes(hostname)) {
          compute.gatewayRouting = { ...externalRouting, hostname };
          await writeFile(installationPath, JSON.stringify(external));
          await assert.rejects(load(), (error: unknown) => {
            configurationFailure(
              error,
              "/gatewayRouting/hostname",
              hostname === "api.123"
                ? /Gateway routing hostname must be .*numeric or 0x last label parses as IPv4; use a DNS name resolving to the gateway that its TLS certificate covers/
                : /Gateway routing hostname must be a DNS hostname without a port or path/,
            );
            assert.doesNotMatch(JSON.stringify(error.error.details), /Bad_Host/);
            return true;
          });
          await assert.rejects(
            renderHostname(),
            helmRefusal("gatewayRouting.private.hostname must be a DNS hostname"),
            hostname,
          );
          continue;
        }
        await writeFile(installationPath, example);
        const objects = await resources((await renderHostname()).stdout);
        const api = resourceSpec(objects, "Deployment", "openclaw-enterprise-api", deploymentSpec);
        const input = api.template.spec.containers[0]?.env.find(
          ({ name }) => name === "OCC_CHART_GATEWAY_ROUTING",
        );
        assert.ok(input?.value);
        const loaded = await load(input.value);
        assert.ok(loaded, "Expected the production example to load");
        const routing = loaded.installation.drivers.compute.configuration.gatewayRouting;
        assert.ok(Check(loadedGatewayRouting, routing), "Expected loaded Compute routing");
        const listener = httpsListener(objects, productionGatewayName);
        const envoy = resourceSpec(objects, "EnvoyProxy", productionGatewayName, envoyProxySpec);
        const certificateName = `${productionGatewayName}-tls`;
        const certificate = resourceSpec(
          objects,
          "Certificate",
          certificateName,
          leafCertificateSpec,
        );
        assert.ok(
          listener.tls?.certificateRefs.some(({ name }) => name === certificate.secretName),
        );
        const expected =
          hostname ||
          `${envoy.provider.kubernetes.envoyService.name}.${routing.envoyNamespace}.svc`;
        assert.equal(listener.hostname, expected);
        assert.deepEqual(certificate.dnsNames, [expected]);
        const identityError = checkServerIdentity(expected, {
          ...peer,
          subject: {},
          subjectaltname: certificate.dnsNames.map((name) => `DNS:${name}`).join(", "),
        });
        assert.equal(identityError, undefined);
        assert.equal(routing.hostname, hostname || undefined);
      }
      for (const domain of ["192.0.2.1", "previews.example.test", "0xdead.previews.example.test"]) {
        compute.gatewayRouting = {
          ...externalRouting,
          public: { domains: [{ purpose: "sandbox", hostname: `*.${domain}` }] },
        };
        await writeFile(installationPath, JSON.stringify(external));
        const rendered = () =>
          render({ ...sandboxValues, "gatewayRouting.public.domains[0].hostname": `*.${domain}` });
        if (domain === "192.0.2.1") {
          await assert.rejects(load(), (error: unknown) => {
            assert.ok(error instanceof ConfigurationValidationError);
            assert.equal(error.error.details[0]?.path, "/gatewayRouting/public/domains/0/hostname");
            return true;
          });
          await assert.rejects(
            rendered(),
            /must be a DNS hostname without a numeric or 0x last label/,
          );
        } else {
          assert.ok(await load(), "Expected the sandbox domain to load");
          await rendered();
        }
      }
    },
  );
}

export function registerExternalGatewayTrustCase({
  externalGatewayRoutingValues,
  serviceName,
  rootSecret,
}: ExternalGatewayTrustCase): void {
  test(
    "private Envoy Gateway routing preserves explicit hostnames and external CA trust",
    tooling,
    async () => {
      await assert.rejects(
        render({
          ...gatewayRoutingValues,
          "gatewayRouting.private.issuerRef.name": "",
          "gatewayRouting.private.caSecretName": "occ-private-ca",
          "gatewayRouting.private.caSecretKey": "ca.crt",
        }),
        /caSecretName and gatewayRouting\.private\.caSecretKey require an external issuerRef\.name/,
      );
      const configured = await resources(
        (
          await render({
            ...externalGatewayRoutingValues,
            "gatewayRouting.private.caSecretName": "occ-private-ca",
            "gatewayRouting.private.caSecretKey": "ca.crt",
          })
        ).stdout,
      );
      for (const component of ["api", "worker"]) {
        const deployment = resourceSpec(
          configured,
          "Deployment",
          `openclaw-enterprise-${component}`,
          deploymentSpec,
        );
        const pod = deployment.template.spec;
        const container = pod.containers.find(({ name }) => name === component);
        assert.ok(container, `Expected ${component} in its Deployment`);
        assert.deepEqual(pod.volumes.find(({ name }) => name === "gateway-ca")?.secret, {
          secretName: "occ-private-ca",
          items: [{ key: "ca.crt", path: "ca.crt" }],
        });
        assert.deepEqual(
          container.volumeMounts.find(({ name }) => name === "gateway-ca"),
          {
            name: "gateway-ca",
            mountPath: "/etc/openclaw/gateway-ca",
            readOnly: true,
          },
        );
        assert.equal(
          container.env.find(({ name }) => name === "NODE_EXTRA_CA_CERTS")?.value,
          "/etc/openclaw/gateway-ca/ca.crt",
        );
      }
      assert.equal(findResource(configured, "Certificate", rootSecret), undefined);
      assert.equal(findResource(configured, "Issuer", `${serviceName}-ca`), undefined);

      assert.equal(
        httpsListener(configured, productionGatewayName).hostname,
        "agents.example.internal",
      );
      const certificateName = `${productionGatewayName}-tls`;
      const leafCertificate = resourceSpec(
        configured,
        "Certificate",
        certificateName,
        leafCertificateSpec,
      );
      assert.deepEqual(leafCertificate, {
        secretName: certificateName,
        duration: "2160h",
        renewBefore: "720h",
        dnsNames: ["agents.example.internal"],
        issuerRef: {
          name: "occ-private-issuer",
          kind: "ClusterIssuer",
          group: "cert-manager.io",
        },
      });
      const envoyProxy = resourceSpec(
        configured,
        "EnvoyProxy",
        productionGatewayName,
        envoyProxySpec,
      );
      assert.equal(envoyProxy.provider.kubernetes.envoyDeployment, undefined);
      assert.deepEqual(envoyProxy.provider.kubernetes.envoyService, {
        name: serviceName,
        type: "ClusterIP",
      });
    },
  );
}

export function registerExistingSecretGatewayTlsCase({ rootSecret }: { rootSecret: string }): void {
  test(
    "gatewayRouting.private.tlsMode existingSecret omits cert-manager objects and mounts optional CA trust",
    tooling,
    async () => {
      const existingBase: ChartValues = {
        ...gatewayRoutingValues,
        "gatewayRouting.private.tlsMode": "existingSecret",
        "gatewayRouting.private.tlsSecretName": "occ-private-gateway-tls",
      };
      const withCa = await resources(
        (
          await render({
            ...existingBase,
            "gatewayRouting.private.caSecretName": "occ-private-gateway-ca",
            "gatewayRouting.private.caSecretKey": "ca.crt",
          })
        ).stdout,
      );
      assert.deepEqual(
        withCa.filter(({ apiVersion }) => apiVersion.startsWith("cert-manager.io/")),
        [],
      );
      assert.deepEqual(
        httpsListener(withCa, productionGatewayName).tls?.certificateRefs.map(({ name }) => name),
        ["occ-private-gateway-tls"],
      );
      for (const component of ["api", "worker"]) {
        const pod = resourceSpec(
          withCa,
          "Deployment",
          `openclaw-enterprise-${component}`,
          deploymentSpec,
        ).template.spec;
        const container = pod.containers.find(({ name }) => name === component);
        assert.ok(container, `Expected ${component} in its Deployment`);
        assert.deepEqual(pod.volumes.find(({ name }) => name === "gateway-ca")?.secret, {
          secretName: "occ-private-gateway-ca",
          items: [{ key: "ca.crt", path: "ca.crt" }],
        });
        assert.deepEqual(
          container.volumeMounts.find(({ name }) => name === "gateway-ca"),
          {
            name: "gateway-ca",
            mountPath: "/etc/openclaw/gateway-ca",
            readOnly: true,
          },
        );
        assert.equal(
          container.env.find(({ name }) => name === "NODE_EXTRA_CA_CERTS")?.value,
          "/etc/openclaw/gateway-ca/ca.crt",
        );
      }

      // When OIDC also brings a private CA, assemble-api-ca reports the operator's Gateway CA Secret.
      const withOidcCa = await resources(
        (
          await render({
            ...existingBase,
            "gatewayRouting.private.caSecretName": "occ-private-gateway-ca",
            "gatewayRouting.private.caSecretKey": "ca.crt",
            "database.caSecretName": "occ-db-ca",
            "database.caKey": "ca.pem",
            "auth.recoveryUserId": "user_admin1",
            "auth.oidc.enabled": "true",
            "auth.oidc.issuer": "https://idp.example.test/realms/oce",
            "auth.oidc.authorizationUrl": "https://idp.example.test/auth",
            "auth.oidc.tokenUrl": "https://idp.example.test/token",
            "auth.oidc.jwksUrl": "https://idp.example.test/jwks",
            "auth.oidc.secretName": "occ-oidc-client",
            "auth.oidc.caSecretName": "occ-oidc-ca",
            "auth.oidc.caSecretKey": "ca.crt",
          })
        ).stdout,
      );
      const apiPod = resourceSpec(
        withOidcCa,
        "Deployment",
        "openclaw-enterprise-api",
        deploymentSpec,
      ).template.spec;
      const assembler = apiPod.initContainers?.find(({ name }) => name === "assemble-api-ca");
      const sourcesRaw = assembler?.env?.find(({ name }) => name === "OCC_CA_SOURCES")?.value;
      assert.ok(sourcesRaw);
      const sources = JSON.parse(sourcesRaw) as Record<string, string>;
      assert.match(
        sources["/etc/openclaw/gateway-ca/ca.crt"] ?? "",
        /gatewayRouting\.private\.caSecretName Secret "occ-private-gateway-ca" key "ca\.crt"/,
      );

      // Without caSecretName, no gateway-ca volume is mounted and the mount path stays free.
      // The chart also does not reserve the unused chart-managed root Secret name.
      const withoutCa = await resources(
        (
          await render({
            ...existingBase,
            "gatewayRouting.private.tlsSecretName": rootSecret,
            "database.caSecretName": "occ-db-ca",
            "database.caKey": "ca.pem",
            "database.caMountPath": "/etc/openclaw/gateway-ca",
          })
        ).stdout,
      );
      assert.deepEqual(
        withoutCa.filter(({ apiVersion }) => apiVersion.startsWith("cert-manager.io/")),
        [],
      );
      for (const component of ["api", "worker"]) {
        const pod = resourceSpec(
          withoutCa,
          "Deployment",
          `openclaw-enterprise-${component}`,
          deploymentSpec,
        ).template.spec;
        assert.equal(
          pod.volumes.find(({ name }) => name === "gateway-ca"),
          undefined,
        );
      }

      // With caSecretName set, /etc/openclaw/gateway-ca remains reserved.
      await assert.rejects(
        render({
          ...existingBase,
          "gatewayRouting.private.caSecretName": "occ-private-gateway-ca",
          "gatewayRouting.private.caSecretKey": "ca.crt",
          "database.caSecretName": "occ-db-ca",
          "database.caKey": "ca.pem",
          "database.caMountPath": "/etc/openclaw/gateway-ca",
        }),
        /database\.caMountPath must be distinct/,
      );

      // Default (omitted or empty) stays cert-manager.
      for (const override of [{}, { "gatewayRouting.private.tlsMode": "" }]) {
        const defaultRendered = await resources(
          (await render({ ...gatewayRoutingValues }, { strings: override })).stdout,
        );
        assert.ok(
          defaultRendered.some(({ apiVersion }) => apiVersion === "cert-manager.io/v1"),
          "default tlsMode must continue rendering cert-manager resources",
        );
      }

      // Invalid combinations and values are rejected clearly.
      await assert.rejects(
        render({
          ...gatewayRoutingValues,
          "gatewayRouting.private.tlsMode": "existingSecret",
        }),
        /gatewayRouting\.private\.tlsSecretName is required when gatewayRouting\.private\.tlsMode is existingSecret/,
      );
      await assert.rejects(
        render({
          ...existingBase,
          "gatewayRouting.private.issuerRef.name": "external-issuer",
        }),
        /gatewayRouting\.private\.issuerRef\.name must be empty when gatewayRouting\.private\.tlsMode is existingSecret/,
      );
      await assert.rejects(
        render({
          ...existingBase,
          "gatewayRouting.private.caSecretName": "occ-private-gateway-ca",
        }),
        /gatewayRouting\.private\.caSecretName and gatewayRouting\.private\.caSecretKey must be set together/,
      );
      await assert.rejects(
        render({
          ...existingBase,
          "gatewayRouting.private.caSecretKey": "ca.crt",
        }),
        /gatewayRouting\.private\.caSecretName and gatewayRouting\.private\.caSecretKey must be set together/,
      );
      await assert.rejects(
        render({
          ...existingBase,
          "gatewayRouting.private.caSecretName": "occ-private-gateway-tls",
          "gatewayRouting.private.caSecretKey": "ca.crt",
        }),
        /gatewayRouting\.private\.caSecretName must name a dedicated Secret/,
      );
      await assert.rejects(
        render({
          ...gatewayRoutingValues,
          "gatewayRouting.private.tlsMode": "bogus",
        }),
        /gatewayRouting\.private\.tlsMode must be cert-manager or existingSecret/,
      );
      for (const nonString of ["true", "123"]) {
        await assert.rejects(
          render({
            ...gatewayRoutingValues,
            "gatewayRouting.private.tlsMode": nonString,
          }),
          helmRefusal(`gatewayRouting.private.tlsMode ${stringNameMessage}`),
        );
      }
    },
  );
}

export function registerPrivateGatewayCertificateProfileCase(): void {
  test(
    "private Gateway qualification issuer can retain the installed root trust",
    tooling,
    async () => {
      const automatic = await resources((await render(gatewayRoutingValues)).stdout);
      const root = automatic.find(
        (object) => object.kind === "Certificate" && asRecord(object.spec)?.isCA === true,
      );
      assert.ok(root, "Expected the automatic private root Certificate");
      const rootSpec = asRecord(root.spec);
      assert.ok(rootSpec);
      assert.deepEqual(rootSpec.privateKey, {
        algorithm: "ECDSA",
        size: 256,
        rotationPolicy: "Never",
      });
      assert.equal(typeof rootSpec.secretName, "string");
      const selected = await resources(
        (
          await render({
            ...gatewayRoutingValues,
            "gatewayRouting.private.issuerRef.name": "qa-private-ca",
            "gatewayRouting.private.issuerRef.kind": "Issuer",
            "gatewayRouting.private.caSecretName": String(rootSpec.secretName),
            "gatewayRouting.private.caSecretKey": "tls.crt",
            "gatewayRouting.private.certificateProfile": "ecdsa-p384-sha384-v1",
          })
        ).stdout,
      );
      const certificateName = `${productionGatewayName}-tls`;
      const before = resourceSpec(automatic, "Certificate", certificateName, leafCertificateSpec);
      const after = resourceSpec(selected, "Certificate", certificateName, leafCertificateSpec);
      assert.deepEqual(after.issuerRef, {
        name: "qa-private-ca",
        kind: "Issuer",
        group: "cert-manager.io",
      });
      assert.equal(after.secretName, before.secretName);
      assert.deepEqual(after.dnsNames, before.dnsNames);
      assert.equal(after.duration, before.duration);
      assert.equal(after.renewBefore, before.renewBefore);
      for (const component of ["api", "worker"]) {
        const pod = (objects: ChartResource[]) =>
          resourceSpec(objects, "Deployment", `openclaw-enterprise-${component}`, deploymentSpec)
            .template.spec;
        assert.deepEqual(
          pod(selected).volumes.find(({ name }) => name === "gateway-ca"),
          pod(automatic).volumes.find(({ name }) => name === "gateway-ca"),
        );
        assert.deepEqual(
          pod(selected).containers.find(({ name }) => name === component)?.env,
          pod(automatic).containers.find(({ name }) => name === component)?.env,
        );
      }
    },
  );
  test(
    "private Gateway certificate profile preserves defaults and requests the external leaf",
    tooling,
    async (t) => {
      const profile = "ecdsa-p384-sha384-v1";
      const field = "gatewayRouting.private.certificateProfile";
      const external = {
        ...gatewayRoutingValues,
        "gatewayRouting.private.hostname": "agents.example.internal",
        "gatewayRouting.private.issuerRef.name": "private-ca",
        "gatewayRouting.private.issuerRef.kind": "Issuer",
        "gatewayRouting.private.caSecretName": "private-public-ca",
        "gatewayRouting.private.caSecretKey": "bundle.pem",
      };
      // Compare whole real chart outputs. The opt-in must change only the leaf
      // request; defaults, route authorization and controller trust stay intact.
      for (const tlsSecretName of ["", "alternate-private-tls"]) {
        const values = { ...external, "gatewayRouting.private.tlsSecretName": tlsSecretName };
        const before = await resources((await render(values)).stdout);
        const after = await resources((await render({ ...values, [field]: profile })).stdout);
        const expected = structuredClone(before);
        const certificate = findResource(
          expected,
          "Certificate",
          tlsSecretName || `${productionGatewayName}-tls`,
        );
        assert.ok(certificate, "Expected the private leaf Certificate");
        certificate.spec = {
          ...asRecord(certificate.spec),
          signatureAlgorithm: "ECDSAWithSHA384",
          privateKey: {
            algorithm: "ECDSA",
            size: 384,
            encoding: "PKCS8",
            rotationPolicy: "Always",
          },
          usages: ["digital signature", "server auth"],
        };
        assert.deepEqual(after, expected);
        assert.deepEqual(
          await resources((await render({ ...values, [field]: "" })).stdout),
          before,
        );
      }
      assert.deepEqual(
        await resources((await render({ ...gatewayRoutingValues, [field]: "" })).stdout),
        await resources((await render(gatewayRoutingValues)).stdout),
      );
      for (const overrides of [
        { [field]: "unknown" },
        { [field]: profile, "gatewayRouting.enabled": "false" },
        {
          [field]: profile,
          "gatewayRouting.private.tlsMode": "existingSecret",
          "gatewayRouting.private.issuerRef.name": "",
          "gatewayRouting.private.tlsSecretName": "existing-private-tls",
        },
        { [field]: profile, "gatewayRouting.private.issuerRef.name": "" },
        { [field]: profile, "gatewayRouting.private.caSecretName": "" },
        { [field]: profile, "gatewayRouting.private.caSecretKey": "" },
      ]) {
        await assert.rejects(
          render({ ...external, ...overrides }),
          /gatewayRouting\.private\.certificateProfile/,
        );
      }
      const directory = await temporaryDirectory(t, "gateway-certificate-profile-");
      for (const [index, invalid] of [false, 0, [], {}].entries()) {
        const path = join(directory, `${index}.json`);
        await writeFile(
          path,
          JSON.stringify({ gatewayRouting: { private: { certificateProfile: invalid } } }),
        );
        await assert.rejects(
          render(external, { valuesFiles: [path] }),
          /certificateProfile must be a string/,
        );
      }
    },
  );
}

export function registerExecutionGatewayHostnameCase(): void {
  test("execution chart refuses a harness hostname Compute refuses", tooling, async () => {
    // A later --set or --set-string replaces the helper's routing.hostname.
    const renderHostname = (
      option: "--set" | "--set-string",
      hostname: string,
    ): Promise<{ stdout: string; stderr: string }> =>
      renderExecutionChart(option, `routing.hostname=${hostname}`);
    await assert.rejects(
      renderHostname("--set", "Bad_Host"),
      /routing\.hostname must be a DNS hostname without a port or path/,
    );
    // --set reads these as a number and a boolean; the chart names the field instead of failing in len.
    for (const hostname of ["123", "true"]) {
      await assert.rejects(
        renderHostname("--set", hostname),
        helmRefusal(`routing.hostname ${stringNameMessage}`),
        hostname,
      );
    }
    for (const hostname of [
      "123",
      "127.1",
      "0x",
      "0x.0.0.1",
      "1.2.3.4.5",
      "api.0x10",
      "api.123",
      "999.1.2.3",
      "example.0x10",
    ]) {
      await assert.rejects(
        renderHostname("--set-string", hostname),
        /routing\.hostname must be .*numeric or 0x last label parses as IPv4; use a DNS name resolving to the gateway that its TLS certificate covers/,
        hostname,
      );
    }
    for (const hostname of ["agents.example.invalid", "0xdead.gateway.example.test"]) {
      const rendered = await renderHostname("--set-string", hostname);
      assert.equal(
        httpsListener(await resources(rendered.stdout), "oce-harnesses").hostname,
        hostname,
      );
    }
  });
}

type ProductionValuesRenderer = (
  extraArgs: string[],
  options?: { maxBuffer?: number },
) => Promise<{ stdout: string }>;

export function registerProductionGatewayNameCase(
  renderProductionValuesExample: ProductionValuesRenderer,
): void {
  test("Helm refuses a Gateway name Compute refuses", tooling, async () => {
    const refusals: readonly (readonly [string, string])[] = [
      ["--set", "Bad_Name"],
      ["--set-string", " oce-agent-gateways "],
      ["--set-string", "a".repeat(64)],
    ];
    for (const [flag, gatewayName] of refusals) {
      await assert.rejects(
        renderProductionValuesExample([flag, `gatewayRouting.gatewayName=${gatewayName}`]),
        /gatewayRouting\.gatewayName must be a DNS-safe Kubernetes resource name/,
      );
    }
    const sixtyThree = "a".repeat(63);
    const { stdout } = await renderProductionValuesExample(
      ["--set-string", `gatewayRouting.gatewayName=${sixtyThree}`],
      { maxBuffer: 2_000_000 },
    );
    const gateway = await firstResource(stdout, "Gateway");
    assert.equal(gateway && yamlRecord(gateway.metadata)?.name, sixtyThree);
  });
}

export async function checkRemoteNodeCidrs(t: TestContext): Promise<void> {
  for (const override of [
    { "gatewayRouting.private.remoteNodeCidrs[0]": "not-a-cidr" },
    { "gatewayRouting.private.remoteNodeCidrs[0]": "010.0.0.1/32" },
    { "gatewayRouting.private.remoteNodeCidrs[0]": "12345::/64" },
    { "gatewayRouting.private.remoteNodeCidrs[0]": "::ffff:999.1.2.3/32" },
    // A /0 prefix would remove the source restriction on the private listener.
    { "gatewayRouting.private.remoteNodeCidrs[0]": "0.0.0.0/0" },
    { "gatewayRouting.private.remoteNodeCidrs[0]": "::/0" },
  ]) {
    await assert.rejects(
      render({ ...gatewayRoutingValues, ...override }),
      /gatewayRouting\.private\.remoteNodeCidrs/,
    );
  }

  await render({
    ...gatewayRoutingValues,
    "gatewayRouting.private.remoteNodeCidrs[0]": "10.0.0.1/32",
  });

  // Render the other valid ranges together using the actual Compose QA profile.
  // Packaging defaults can hide a required setting missing from the fixture.
  const cidrs = ["10.0.0.0/8", "::/64", "::ffff:10.0.0.0/120"];
  const values = qaHybridRoutingValues({
    controllerChartImage: "registry.example.invalid/controller@sha256:" + "a".repeat(64),
    consoleUrl: "https://console.example.test",
    adminEmail: "admin@example.test",
    databaseIp: "10.0.0.2",
    nodeIp: "10.0.0.1",
    nodeName: "worker-kubernetes",
    agentNativeAdminDomain: "admin.example.test",
  });
  values.gatewayRouting.private.remoteNodeCidrs = cidrs;
  const directory = await temporaryDirectory(t, "qa-hybrid-routing-");
  const valuesFile = join(directory, "routing-values.json");
  await writeFile(valuesFile, JSON.stringify(values));
  const { stdout } = await renderProductionChart(
    {},
    {
      release: "openclaw-enterprise",
      namespace: "oce-system",
      valuesFiles: [valuesFile],
      omit: Object.keys(productionValues),
    },
  );
  assert.partialDeepStrictEqual(await parseProductionChart(stdout), [
    {
      kind: "NetworkPolicy",
      metadata: { namespace: "envoy-gateway-system" },
      spec: { ingress: [{ from: cidrs.map((cidr) => ({ ipBlock: { cidr } })) }] },
    },
  ]);
}

function itemZero(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : asRecord(value)?.["0"];
}

export function registerExecutionPortAndDnsCase(): void {
  test(
    "execution chart refuses an Envoy HTTPS port or DNS namespace the cluster refuses",
    tooling,
    async () => {
      const template = renderExecutionChart;
      const proxyPolicy = (stdout: string) =>
        firstResource(stdout, "NetworkPolicy", "oce-harness-proxy");
      // Compute validatePort takes integers from 1 to 65535; Sprig int would truncate 10443.5.
      // Sprig int turns a value too big for 64 bits into 0, which the lower bound catches.
      for (const port of ["0", "65536", "10443.5", "-1", "true", "99999999999999999999"]) {
        await assert.rejects(
          template("--set", `routing.envoyHttpsTargetPort=${port}`),
          /routing\.envoyHttpsTargetPort must be an integer TCP port from 1 to 65535/,
          port,
        );
      }
      for (const port of [1, 65535]) {
        const policy = await proxyPolicy(
          (await template("--set", `routing.envoyHttpsTargetPort=${port}`)).stdout,
        );
        const ingress = itemZero(asRecord(policy?.spec)?.ingress);
        const portRule = itemZero(asRecord(ingress)?.ports);
        assert.equal(asRecord(portRule)?.port, port);
      }
      // The DNS egress rule selects kubernetes.io/metadata.name, which holds a Namespace name.
      for (const namespace of ["Kube-System", "kube.system", "-dns", "a".repeat(64)]) {
        await assert.rejects(
          template("--set-string", `dns.namespace=${namespace}`),
          /dns\.namespace must be a Kubernetes namespace name \(a DNS label of at most 63 characters\)/,
          namespace,
        );
      }
      const namespace = "a".repeat(63);
      const policy = await proxyPolicy(
        (await template("--set-string", `dns.namespace=${namespace}`)).stdout,
      );
      const egress = itemZero(asRecord(policy?.spec)?.egress);
      const destination = itemZero(asRecord(egress)?.to);
      const selector = asRecord(asRecord(destination)?.namespaceSelector);
      assert.equal(asRecord(selector?.matchLabels)?.["kubernetes.io/metadata.name"], namespace);
    },
  );
}

const envoyServiceTypeSpec = Type.Object({
  provider: Type.Object({
    kubernetes: Type.Object({ envoyService: Type.Object({ type: Type.String() }) }),
  }),
});

export async function checkGatewayServiceTypes(): Promise<void> {
  // EnvoyProxy envoyService.type accepts only these three. Any other value rendered, and the
  // apply failed after the pre-install hooks had migrated and bootstrapped the Installation.
  for (const serviceType of ["clusterIP", "ExternalName"]) {
    await assert.rejects(
      render({ ...gatewayRoutingValues, "gatewayRouting.serviceType": serviceType }),
      /gatewayRouting\.serviceType must be ClusterIP, LoadBalancer or NodePort/,
      serviceType,
    );
  }
  for (const serviceType of ["LoadBalancer", "NodePort"]) {
    const envoy = await firstResource(
      (await render({ ...gatewayRoutingValues, "gatewayRouting.serviceType": serviceType })).stdout,
      "EnvoyProxy",
    );
    assert.ok(Check(envoyServiceTypeSpec, envoy?.spec), "Expected an EnvoyProxy service type");
    assert.equal(envoy.spec.provider.kubernetes.envoyService.type, serviceType);
  }
}
