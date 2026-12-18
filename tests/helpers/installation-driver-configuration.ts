import type { KubernetesComputeDriverOptions } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type { KubernetesConfigurationDriverOptions } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import type { KubernetesAuthentication } from "../../apps/controller/src/drivers/kubernetes/authentication.ts";
import type { OpenShellSandboxDriverOptions } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import type { KubernetesSecretDriverOptions } from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import type { StrandsBoxOptions } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import type { OpenShellBackendDefinition } from "../../packages/contracts/src/index.ts";

const image = `registry.example/agent@sha256:${"a".repeat(64)}`;

export function strandsBoxOptions(namespace?: string, arch = "arm64"): StrandsBoxOptions {
  return {
    kubernetes: {
      ...(namespace !== undefined && { stockLauncher: { namespace } }),
      seccompProfile: "oce-strands-box-v0.3.1.json",
      nodeSelector: { "kubernetes.io/arch": arch },
      controlPlanePeer: { namespace: "control-plane", podLabels: { app: "worker" } },
    },
    policy: { networkPolicies: [] },
  };
}

function containerResources() {
  return {
    requests: { cpu: "100m", memory: "128Mi" },
    limits: { cpu: "500m", memory: "256Mi" },
  };
}

function inClusterAuthentication(): KubernetesAuthentication {
  return { mode: "inCluster" };
}

export function createInstallationDriverConfiguration() {
  const images = { gateway: image, agent: image, requireImmutableDigest: true };
  // The file schema accepts the projection fields even when the mode disables projection.
  const servicePrincipalCredentials: {
    mode: KubernetesComputeDriverOptions["servicePrincipalCredentials"]["mode"];
    audience: string;
    expirationSeconds: number;
  } = {
    mode: "projectedServiceAccountToken",
    audience: "openclaw-enterprise",
    expirationSeconds: 900,
  };
  return {
    occ: { cluster: "production-west" },
    drivers: {
      configuration: {
        id: "config-kubernetes",
        configuration: {
          authentication: inClusterAuthentication(),
        } satisfies KubernetesConfigurationDriverOptions,
      },
      iam: {
        id: "native-iam",
        configuration: {},
      },
      compute: {
        id: "compute-kubernetes",
        configuration: {
          authentication: inClusterAuthentication(),
          images,
          resources: {
            gateway: containerResources(),
            agent: containerResources(),
            namespace: { quota: { pods: "10" }, containerDefaults: containerResources() },
          },
          network: {
            dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
            gatewayPort: 8080,
            gatewayTrustedProxyCidrs: ["127.0.0.1/32"],
            gatewayClients: [{ namespace: "occ-system", podLabels: { app: "controller" } }],
          },
          servicePrincipalCredentials,
          runtime: {
            gatewayStorageClassName: "local-path",
            transportSecretPrefix: "openclaw-agent-transport",
            gatewayNodeSelector: { "oce-role": "control-plane" },
          },
        } satisfies KubernetesComputeDriverOptions,
      },
      secret: {
        id: "secret-kubernetes",
        configuration: {
          authentication: inClusterAuthentication(),
        } satisfies KubernetesSecretDriverOptions,
      },
    },
  };
}

/** A production-shaped Installation with the bundled OpenShell Sandbox and Credential Proxy. */
export function createCredentialProxyInstallationConfiguration() {
  const configuration = createInstallationDriverConfiguration();
  configuration.drivers.compute.configuration.servicePrincipalCredentials.mode = "disabled";
  const backend = [
    {
      id: "openshell",
      type: "openshell",
      configuration: {
        endpoint: "https://openshell.example.test:8080",
        auth: { mode: "bearerTokenFile", path: "/etc/openclaw/openshell/token" },
      },
      drivers: {
        sandbox: "openshell-sandbox",
      },
    },
  ] satisfies [OpenShellBackendDefinition];
  const sandbox = {
    id: "openshell-sandbox",
    configuration: {
      gateway: {},
      kubernetes: {
        serviceAccount: { mode: "gatewayConfigured" },
        sandboxDataMount: {
          subPath: "workspace",
          mountPath: "/sandbox/oce/workspace",
          readOnly: false,
        },
      },
      policy: {
        process: { runAsUser: "1000", runAsGroup: "1000" },
        networkPolicies: [
          {
            name: "inference",
            endpoints: [{ host: "provider.example.test", ports: [443] }],
            binaries: [{ path: "/usr/bin/model-client" }],
          },
        ],
      },
    } satisfies OpenShellSandboxDriverOptions,
  };
  return {
    ...configuration,
    backend,
    drivers: {
      ...configuration.drivers,
      compute: {
        ...configuration.drivers.compute,
        configuration: {
          ...configuration.drivers.compute.configuration,
          network: {
            ...configuration.drivers.compute.configuration.network,
            excludedCidrs: ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"],
          },
        },
      },
      sandbox,
      credential_proxy: { id: sandbox.id, implementation: "openshell" },
      token_service: { id: "occ", configuration: {} },
    },
  };
}

/** A production-shaped Strands Box selector with a separate saved revision identity. */
export function createStrandsCredentialProxyInstallationConfiguration() {
  const configuration = createInstallationDriverConfiguration();
  const { compute } = configuration.drivers;
  const { gatewayClients: _gatewayClients, ...network } = compute.configuration.network;
  const namespace = "strands-workload";
  const strands = strandsBoxOptions(namespace, "amd64");
  const sandboxId = "strands-box-sandbox";
  return {
    ...configuration,
    drivers: {
      ...configuration.drivers,
      compute: {
        ...compute,
        configuration: {
          ...compute.configuration,
          network: {
            ...network,
            excludedCidrs: ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"],
            providerHarness: { mode: "namespace", port: 18790 },
          },
          gatewayRouting: {
            hostname: "agents.example.test",
            gatewayName: "gateways",
            gatewayNamespace: "occ-system",
            envoyNamespace: "envoy",
          },
        },
      },
      sandbox: {
        id: sandboxId,
        configuration: {
          ...strands,
          kubernetes: {
            ...strands.kubernetes,
            stockLauncher: {
              namespace,
            },
          },
        },
      },
      credential_proxy: { id: sandboxId, implementation: "strands-box" },
      token_service: { id: "occ", configuration: {} },
    },
  };
}
