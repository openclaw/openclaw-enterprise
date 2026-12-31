import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { join } from "node:path";
import { addAbortSignal } from "node:stream";
import {
  kubernetesNamespaceName,
  type StockKubernetesNamespace,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { githubRepositoryGitRequests } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import type { strandsBoxResources } from "../../apps/controller/src/drivers/sandbox/strands-box/resources.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import {
  admitRepositoryNetworkPolicy,
  type DeploymentRequestMatch,
  type OpenClawConfigurationDocument,
} from "../../packages/contracts/src/index.ts";
import { agentRuntimeConfiguration } from "../../packages/occ/src/agent-harness-topology.ts";
import { containerProgram } from "../conformance/kubernetes-workload-program-cases.ts";
import type { CleanupRegistrar } from "../helpers/cleanup-registrar.ts";
import { strandsBoxOptions as selection } from "../helpers/installation-driver-configuration.ts";
import { socketDirectory } from "../helpers/socket-directory.ts";
import { apiKeyAuth, gatewayRouting, tenant } from "../helpers/kubernetes-routed-scenarios.mjs";
import { providerEndpointFixture } from "./kubernetes-provider-endpoint.mjs";

export { selection };

export const boxCluster = {
  authentication: { mode: "inCluster" },
  routing: gatewayRouting,
  dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
  excludedCidrs: ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"],
} as const;

export const managedBoxSelection = { ...boxCluster, managed: true } as const;

type Context = Parameters<typeof strandsBoxResources>[0];
type RevisionIdentity = Pick<
  Context["revision"],
  "id" | "agentId" | "revision" | "servicePrincipalId"
>;

export function boxWorkspaceProgram(command: readonly string[]) {
  return containerProgram({ args: command.slice(command.indexOf("-e") + 1) });
}

export async function preparedHarness(
  delivery: "direct" | "interceptor" = "interceptor",
): Promise<Context> {
  return (await preparedHarnessFixture(undefined, undefined, { delivery })).context;
}

/** Capture Compute's handoff without creating a workload. The selected Box
 * Driver admits the revision's actual network rules before Compute prepares it. */
export function boxEndpointFixture(
  box: StrandsBoxSandboxDriver,
  settings: Parameters<typeof providerEndpointFixture>[0] = {},
) {
  const fixture = providerEndpointFixture({
    ...settings,
    revisionOverrides: {
      ...settings.revisionOverrides,
      sandboxDriverId: box.id,
      sandboxPolicy: box.admitNetworkPolicy([], 1),
    },
  });
  Object.assign(fixture.sandbox, { id: box.id, implementation: box.implementation });
  Object.assign(fixture.revision.compute, {
    admission: fixture.driver.admitRevision(fixture.revision),
  });
  return fixture;
}

/** Prepares a Strands revision, optionally admitting a custom Configuration through `configureWith`. */
export async function preparedHarnessFixture(
  configuration?: OpenClawConfigurationDocument,
  configureWith?: StrandsBoxSandboxDriver,
  {
    delivery = "interceptor",
    identity,
  }: {
    delivery?: "direct" | "interceptor";
    identity?: RevisionIdentity;
  } = {},
) {
  // Capture the real Compute-generated launch description, including the
  // distinct model and transport keys in one revision-owned Secret.
  const box =
    configureWith ??
    new StrandsBoxSandboxDriver(
      selection(delivery === "interceptor" ? kubernetesNamespaceName(tenant.id) : undefined),
      { ...boxCluster, id: "sandbox-provider" },
    );
  const fixture = boxEndpointFixture(box, {
    servicePrincipalCredentials: { mode: "disabled" },
    revisionOverrides: {
      ...identity,
      ...(configuration !== undefined && { configuration }),
      harnessAuth: { ...apiKeyAuth, startup: { delivery, loginMode: "api_key" } },
    },
  });
  if (configuration !== undefined) {
    // Admit the Configuration as the Agent workflow does, through the Sandbox Driver.
    Object.assign(fixture.revision, {
      configuration: agentRuntimeConfiguration(
        configuration,
        fixture.revision.harness,
        fixture.driver,
        box,
        "info",
      ).values,
    });
    Object.assign(fixture.revision.compute, {
      admission: fixture.driver.admitRevision(fixture.revision),
    });
  }
  await fixture.prepare();
  fixture.setGatewayServing();
  fixture.setSetupAvailable(true);
  fixture.observePods([fixture.pod("ready")]);
  assert.equal((await fixture.prepare()).ready, true);
  return { context: fixture.provisions[0]! as Context, objects: fixture.objects };
}

export function stockGitAccess(
  revision: Context["revision"],
  sourceId: string,
  {
    access,
    api = [],
    publicRequests = [],
  }: {
    access: "read" | "write";
    api?: readonly DeploymentRequestMatch[];
    publicRequests?: readonly DeploymentRequestMatch[];
  },
) {
  const grants = [{ repository: "acme/app", access }];
  const requests = [...githubRepositoryGitRequests(grants), ...api];
  const deployment = revision.credentialDeployment!;
  const sources = revision.credentialSources!;
  return {
    credentialSources: [
      ...sources,
      {
        sourceId,
        sourceType: "github-app-installation",
        tokenServiceInstanceId: sources[0]!.tokenServiceInstanceId,
      },
    ],
    credentialDeployment: {
      ...deployment,
      networkAccessPolicy: {
        allowed: [...deployment.networkAccessPolicy.allowed, ...requests, ...publicRequests],
      },
      bindings: [
        ...deployment.bindings,
        {
          bindingRef: "repository",
          sourceRef: {
            kind: "credential_source" as const,
            namespaceId: revision.namespaceId,
            id: sourceId,
          },
          consumer: { kind: "repository" as const },
          projection: { environment: "GITHUB_TOKEN" },
          injectionPolicy: {
            allowedRequests: requests.map((request) => ({
              ...request,
              presentation: { header: "authorization" },
            })),
          },
        },
      ],
    },
    sandboxPolicy: {
      ...revision.sandboxPolicy!,
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants)!,
    },
    repositoryCredentials: {
      authorization: "credential_source" as const,
      driver: { id: "repo", implementation: "github" },
      bindings: [
        {
          backendId: "github-backend",
          repositoryRef: "app",
          profile: "github-repository" as const,
          grant: {
            providerInstanceId: "github-provider",
            repositoryId: "1001",
            grantId: "grant-1",
          },
        },
      ],
    },
  };
}

export async function stockDeploymentCandidate(
  issuer?: {
    instanceId: string;
    registerSource: (namespace: Context["namespace"]) => Promise<string>;
    stockNamespace?: StockKubernetesNamespace;
  },
  identity?: RevisionIdentity,
) {
  const { context } = await preparedHarnessFixture(
    undefined,
    undefined,
    identity ? { identity } : {},
  );
  const { namespaceId, configurationId } = context.revision;
  const sourceId = issuer
    ? await issuer.registerSource(context.namespace)
    : "cs_11111111-1111-4111-8111-111111111111";
  const driverId = "strands-test";
  const stagedOptions = selection(context.namespace.name);
  const sandbox = new StrandsBoxSandboxDriver(stagedOptions, {
    ...managedBoxSelection,
    id: driverId,
    sandboxNetworkPolicyDefaults: [],
    stockNamespace: issuer?.stockNamespace,
  });
  const route = {
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const allowed = [{ ...route, binary: "/**" }];
  const deployment: NonNullable<Context["revision"]["credentialDeployment"]> = {
    driver: { id: driverId, implementation: "strands-box", configurationId: "a".repeat(64) },
    proxyDriverId: driverId,
    bindings: [
      {
        bindingRef: "model",
        sourceRef: { kind: "credential_source", id: sourceId, namespaceId },
        consumer: { kind: "model", providerId: "codex" },
        projection: { environment: "OPENAI_API_KEY" },
        injectionPolicy: {
          allowedRequests: allowed.map((request) => ({
            ...request,
            presentation: { header: "authorization" },
          })),
        },
      },
    ],
    networkAccessPolicy: { allowed },
  };
  const revision = {
    ...context.revision,
    compute: { ...context.revision.compute },
    sandboxDriverId: driverId,
    sandboxPolicy: sandbox.admitNetworkPolicy([], 1),
    credentialSources: [
      { sourceId, sourceType: "static", tokenServiceInstanceId: issuer?.instanceId ?? "issuer" },
    ],
    harnessAuth: {
      method: "credential_source",
      sourceId,
    },
    credentialDeployment: deployment,
  } satisfies Context["revision"];
  return {
    stagedOptions,
    context,
    route,
    allowed,
    deployment,
    sourceId,
    configurationId,
    sandbox,
    revision,
  };
}

export async function stagedStockFixture(
  issuer?: {
    instanceId: string;
    registerSource: (namespace: Context["namespace"]) => Promise<string>;
    stockNamespace?: StockKubernetesNamespace;
  },
  identity?: RevisionIdentity,
) {
  const {
    stagedOptions,
    context,
    route,
    allowed,
    deployment,
    sourceId,
    configurationId,
    sandbox,
    revision,
  } = await stockDeploymentCandidate(issuer, identity);
  // Capture Compute's actual staged transport delivery and launch requirements.
  // Direct startup inputs can carry a different kind of credential projection.
  const proxy = new StrandsBoxCredentialProxyDriver(sandbox);
  const fixture = providerEndpointFixture({
    sandboxDriver: sandbox,
    revisionOverrides: identity ?? {},
    servicePrincipalCredentials: { mode: "disabled" },
  });
  Object.assign(fixture.driver, {
    credentialDeliveryRegistration: {
      ref: deployment.driver,
      require: (capability: string) => (capability === "sandbox" ? sandbox : proxy),
    },
  });
  const captured = new Error("Captured Box provision request");
  let staged: Context | undefined;
  sandbox.workspaceNodePeerLabels = async () => undefined;
  sandbox.provisionStagedHarness = async (input) => {
    staged = input;
    throw captured;
  };
  Object.assign(revision.compute, { admission: fixture.driver.admitRevision(revision) });
  const prepare = {
    harnessAuth: revision.harnessAuth,
    configureCredentialDeployment: async () => assert.fail("No execution has been staged"),
  };
  await fixture.prepare(revision, prepare);
  fixture.setGatewayServing();
  fixture.setSetupAvailable(true);
  fixture.observePods([fixture.pod("ready")]);
  await assert.rejects(fixture.prepare(revision, prepare), (error) => error === captured);
  assert.ok(staged);
  sandbox.provisionStagedHarness = StrandsBoxSandboxDriver.prototype.provisionStagedHarness;
  return {
    staged,
    stagedOptions,
    context,
    route,
    allowed,
    deployment,
    sourceId,
    configurationId,
    sandbox,
    proxy,
    fixture,
    prepare,
  };
}

export async function credsdSocketPath(t: CleanupRegistrar) {
  const longest = "credsd.sock";
  return join(await socketDirectory(t, "box-", { longest }), longest);
}

/** The expires_at stock-credsd answers for a rotating token: its real expiry or a 30 s lease. */
export function credsdLease(expiresAt: string, nowMs: number) {
  const lease = nowMs + 30_000;
  return Date.parse(expiresAt) <= lease ? expiresAt : new Date(lease).toISOString();
}

export function credsdClient(socketPath: string) {
  return async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const client = addAbortSignal(AbortSignal.timeout(5_000), createConnection(socketPath));
    try {
      client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, ...payload })}\n`);
      let body = "";
      for await (const chunk of client.setEncoding("utf8")) {
        body += chunk;
        const newline = body.indexOf("\n");
        if (newline !== -1) {
          try {
            return JSON.parse(body.slice(0, newline));
          } catch {
            // A parse error can quote part of the credential-bearing reply.
            throw new Error("Invalid credsd reply");
          }
        }
      }
      throw new Error("Incomplete credsd reply");
    } finally {
      client.destroy();
    }
  };
}
