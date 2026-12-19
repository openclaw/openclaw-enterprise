import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { kubernetesHash as hash } from "./kubernetes-real.ts";
import { withBoundedTeardown } from "./bounded-teardown.ts";
import {
  registerRenderedExternalCleanup,
  renderGatewayRoutingManifests,
} from "./workspace-gateway-routing-manifests.ts";

const gatewayReleaseName = "oce-workspace-files";
const gatewayName = `${gatewayReleaseName}-agent-gateways`;
const gatewayServiceKeyName = "occ";
const gatewayIdentity = "occ-workspace-files";
const gatewayIdentityHeader = "x-occ-identity";
const envoyNamespace = process.env.OCC_TEST_ENVOY_GATEWAY_NAMESPACE ?? "envoy-gateway-system";
const certManagerNamespace = process.env.OCC_TEST_CERT_MANAGER_NAMESPACE ?? "cert-manager";
const caSecretName = "oce-workspace-files-ca";
const caIssuerName = "oce-workspace-files-ca";
const tlsSecretName = `${gatewayName}-tls`;

function nonempty(value, name) {
  assert.equal(typeof value, "string", `${name} must be configured.`);
  assert.ok(value.trim().length > 0, `${name} must be nonempty.`);
  return value;
}

function gatewayHostname(platformNamespace) {
  return `occ-gateway-${hash(
    `${platformNamespace}/${gatewayName}`,
  )}.${envoyNamespace}.svc.cluster.local`;
}

function yamlScalar(value) {
  return JSON.stringify(value);
}

export async function ensureEnvoyGatewayControllers({ kubectl, waitFor }) {
  await kubectl("get", "crd", "gateways.gateway.networking.k8s.io");
  await kubectl("get", "crd", "securitypolicies.gateway.envoyproxy.io");
  await kubectl("get", "crd", "certificates.cert-manager.io");
  await waitFor("cert-manager controller readiness", async () => {
    const deployments = JSON.parse(
      await kubectl("get", "deployments", "--namespace", certManagerNamespace, "-o", "json"),
    ).items;
    const availableNames = new Set(
      deployments
        .filter((deployment) =>
          deployment.status?.conditions?.some(
            ({ type, status }) => type === "Available" && status === "True",
          ),
        )
        .map((deployment) => deployment.metadata?.labels?.["app.kubernetes.io/name"]),
    );
    return ["cert-manager", "cainjector", "webhook"].every((name) => availableNames.has(name))
      ? true
      : undefined;
  });
  await waitFor("Envoy Gateway controller readiness", async () => {
    const deployments = JSON.parse(
      await kubectl("get", "deployments", "--namespace", envoyNamespace, "-o", "json"),
    ).items;
    return deployments.some(
      (deployment) =>
        deployment.metadata?.labels?.["app.kubernetes.io/name"] === "gateway-helm" &&
        deployment.status?.conditions?.some(
          ({ type, status }) => type === "Available" && status === "True",
        ),
    )
      ? true
      : undefined;
  });
}

export async function createEnvoyWorkspaceGatewayPlan(
  testContext,
  { platformNamespace, sandboxPreview = false },
  helpers,
) {
  const context = withBoundedTeardown(testContext, { label: "Workspace Gateway cleanup" });
  let apiKey = randomBytes(32).toString("base64url");
  const apiKeySecretName = `oce-gateway-api-key-${hash(platformNamespace)}`;

  await applyGatewayApiKeySecret(helpers, platformNamespace, apiKeySecretName, apiKey);
  const caPem = await ensureCertificateAuthority(platformNamespace, helpers);
  const previewDomain = `preview-${hash(platformNamespace)}.${envoyNamespace}.svc.cluster.local`;
  const publicRouting = sandboxPreview
    ? {
        domains: /** @type {const} */ ([
          { purpose: "sandbox", hostname: `*.${previewDomain}` },
          { purpose: "channels", hostname: `channels.${previewDomain}` },
        ]),
        tlsSecretName: `${gatewayName}-sandbox-tls`,
        listenerPort: 8443,
        ingressPeers: [
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": platformNamespace },
            },
            podSelector: { matchLabels: { "app.kubernetes.io/name": "approved-gateway-client" } },
          },
        ],
      }
    : undefined;
  if (publicRouting !== undefined) {
    await helpers.applyManifest(
      JSON.stringify({
        apiVersion: "cert-manager.io/v1",
        kind: "Certificate",
        metadata: { name: publicRouting.tlsSecretName, namespace: platformNamespace },
        spec: {
          secretName: publicRouting.tlsSecretName,
          dnsNames: [`*.${previewDomain}`],
          issuerRef: { name: caIssuerName, kind: "Issuer" },
        },
      }),
    );
    await helpers.waitFor("sandbox certificate readiness", async () => {
      const certificate = await helpers.resource(
        "certificate",
        publicRouting.tlsSecretName,
        platformNamespace,
      );
      return certificate.status?.conditions?.some(
        ({ type, status }) => type === "Ready" && status === "True",
      );
    });
  }
  const gatewayClassName = `oce-workspace-files-${hash(platformNamespace)}`;
  await ensureGatewayClass(helpers, gatewayClassName);
  // Envoy Gateway holds a finalizer on the class while a Gateway uses it, so a waiting delete
  // would block until the platform Namespace's Gateway is gone. That Namespace may be deleted
  // after this cleanup (finding 1711): request the deletion and let the finalizer complete it.
  context.after(async () => {
    await helpers.kubectl(
      "delete",
      "gatewayclass",
      gatewayClassName,
      "--ignore-not-found=true",
      "--wait=false",
    );
  });
  const gatewayRoutingManifests = await renderGatewayRoutingManifests({
    releaseName: gatewayReleaseName,
    releaseNamespace: platformNamespace,
    envoyNamespace,
    issuerName: caIssuerName,
    apiKeySecretName,
    gatewayClassName,
    hostname: gatewayHostname(platformNamespace),
    publicRouting,
  });
  registerRenderedExternalCleanup(context, gatewayRoutingManifests, platformNamespace, helpers);
  await helpers.applyManifest(gatewayRoutingManifests);
  await waitForGatewayCertificate(platformNamespace, helpers);
  await waitForGatewayProgrammed(platformNamespace, helpers);
  const routing = {
    gatewayName,
    gatewayNamespace: platformNamespace,
    envoyNamespace,
    hostname: gatewayHostname(platformNamespace),
    ...(publicRouting === undefined ? {} : { public: { domains: publicRouting.domains } }),
  };

  return {
    get apiKey() {
      return apiKey;
    },
    apiKeySecretName,
    apiPodLabels: {
      "app.kubernetes.io/name": "openclaw-enterprise",
      "app.kubernetes.io/instance": gatewayReleaseName,
      "app.kubernetes.io/component": "api",
    },
    caSecretName,
    caIssuerName,
    caPem,
    tlsSecretName,
    routing,
    nativeOptions: {
      gatewayAuth: {
        auth: {
          mode: "trusted-proxy",
          identityScopes: { [gatewayIdentity]: ["operator.admin"] },
          trustedProxy: { userHeader: gatewayIdentityHeader, allowUsers: [gatewayIdentity] },
        },
        allowRealIpFallback: true,
        trustedProxies: await clusterPodCidrs(helpers),
      },
    },
    async assertPublishedPreviews(origins) {
      // Include every namespace allowed to attach routes to this Gateway. An
      // extra wildcard, unscoped parent or duplicate host could shadow a preview.
      const selector = `openclaw-enterprise.io/gateway=${hash(`${platformNamespace}/${gatewayName}`)}`;
      const namespaces = JSON.parse(
        await helpers.kubectl("get", "namespaces", "-l", selector, "-o", "json"),
      );
      const published = [];
      for (const { metadata } of namespaces.items) {
        for (const route of await helpers.resources("httproutes", metadata.name)) {
          for (const parent of route.spec.parentRefs ?? []) {
            if (
              parent.name !== gatewayName ||
              (parent.namespace ?? metadata.name) !== platformNamespace
            ) {
              continue;
            }
            if (parent.sectionName === "https") {
              continue;
            }
            assert.equal(parent.sectionName, "public");
            assert.equal(route.spec.hostnames?.length, 1);
            published.push(route.spec.hostnames[0]);
          }
        }
      }
      assert.deepEqual(published.sort(), origins.map((origin) => new URL(origin).hostname).sort());
    },
    async connect(topology) {
      await waitForComputeGatewayRoute(topology, helpers);
      const envoyService = await waitForEnvoyService(platformNamespace, helpers);
      await waitForGatewayProgrammed(platformNamespace, helpers);
      const authority =
        routing.endpointPort === undefined || routing.endpointPort === 443
          ? routing.hostname
          : `${routing.hostname}:${routing.endpointPort}`;
      const gatewayUrl = `wss://${authority}/namespaces/${topology.agent.namespaceId}/agents/${topology.agent.id}`;
      const probe = (input) => runControllerProbe(topology, input);
      return {
        url: gatewayUrl,
        async assertSandboxPreview() {
          assert.ok(publicRouting, "sandbox preview must be selected before provisioning");
          // The private RPC starts the real preview server. Its document stays on
          // the authenticated channel. Only the isolated renderer is public.
          const marker = `preview-${randomUUID()}`;
          const html = `<!doctype html><html><body><h1>${marker}</h1></body></html>`;
          const preview = await probe({ action: "sandbox-preview", url: gatewayUrl, apiKey, html });
          assert.ok(
            preview.html === html,
            "the authenticated preview must return its private document",
          );
          const label = createHash("sha256")
            .update(`${topology.agent.namespaceId}/${topology.agent.id}`)
            .digest("hex")
            .slice(0, 32);
          const hostname = `agent-${label}.${previewDomain}`;
          assert.equal(preview.sandboxOrigin, `https://${hostname}`);
          const routeName = `${topology.gatewayServiceName}-sandbox`;
          const route = await waitForRoute(topology, helpers, routeName, "public");
          assert.deepEqual(route.spec.hostnames, [hostname]);
          // The shell is common to both runtimes. Verify the resolved Service
          // endpoints too, so a route serving the other Agent cannot pass.
          const backends = route.spec.rules.flatMap(({ backendRefs }) => backendRefs);
          assert.equal(backends.length, 1);
          assert.equal(backends[0].name, topology.gatewayServiceName);
          assert.equal(
            backends[0].namespace ?? topology.gatewayPlacement,
            topology.gatewayPlacement,
          );
          assert.equal(backends[0].port, preview.sandboxPort);
          const slices = await helpers.resources(
            "endpointslices",
            topology.gatewayPlacement,
            "-l",
            `kubernetes.io/service-name=${topology.gatewayServiceName}`,
          );
          const ready = slices
            .flatMap(({ endpoints }) => endpoints)
            .filter(({ conditions }) => conditions.ready);
          assert.deepEqual(
            [...new Set(ready.map(({ targetRef }) => targetRef.uid))],
            [topology.gatewayPod.metadata.uid],
          );
          const policy = await waitForRoutePolicy(topology, helpers, routeName, "public");
          const ca = await readFile(
            process.env.OCC_TEST_GATEWAY_CA_CERT_PATH ?? process.env.NODE_EXTRA_CA_CERTS,
            "utf8",
          );
          // Use the selected ingress Pod, so both directions of NetworkPolicy
          // and the actual Service mapping are on the request path.
          const get = async (overrides = {}) =>
            JSON.parse(
              await helpers.kubectl(
                "exec",
                "--namespace",
                platformNamespace,
                topology.approvedClient,
                "--",
                "node",
                "-e",
                publicRequest,
                JSON.stringify({
                  service: `${envoyService.metadata.name}.${envoyNamespace}.svc`,
                  port: publicRouting.listenerPort,
                  hostname,
                  path: preview.sandboxUrl,
                  ca: new X509Certificate(ca).toString(),
                  marker,
                  ...overrides,
                }),
              ),
            );
          const shell = await helpers.waitFor(
            "public preview route and policy propagation",
            async () => {
              const response = await get();
              return response.status === 200 ? response : undefined;
            },
          );
          assert.match(shell.contentType, /text\/html/);
          assert.match(shell.csp, /default-src 'none'/);
          assert.equal(shell.setCookie, false);
          assert.ok(shell.bytes > 0, "the public listener must serve the renderer");
          assert.equal(
            shell.containsDocument,
            false,
            "the public renderer must not contain the private document",
          );
          const head = await get({ method: "HEAD" });
          assert.equal(head.status, 200);
          assert.equal(head.bytes, 0);
          assert.equal((await get({ method: "POST" })).status, 404);
          assert.equal((await get({ path: "/api/config" })).status, 404);
          assert.equal((await get({ hostname: `unknown.${previewDomain}` })).status, 404);
          // No eligible callback transport is installed on either Agent.
          const callback = await get({
            hostname: `channels.${previewDomain}`,
            method: "POST",
            path: `${new URL(gatewayUrl).pathname}/channels/msteams`,
          });
          assert.equal(callback.status, 404);
          const privatePath = await get({
            authority: routing.hostname,
            path: new URL(gatewayUrl).pathname,
          });
          assert.ok(
            [404, 421].includes(privatePath.status),
            "private authority reached the public listener",
          );
          assert.match(
            (await get({ ca: [] })).error,
            /CERT|ISSUER|UNABLE_TO_VERIFY_LEAF_SIGNATURE/,
          );
          await helpers.assertDeniedConnection(
            platformNamespace,
            topology.approvedClient,
            envoyService.spec.clusterIP,
            443,
          );
          testContext.diagnostic(
            `Public preview route generation ${route.metadata.generation} Accepted and ResolvedRefs, policy generation ${policy.metadata.generation} Accepted. TLS GET without a key returned 200. Unmatched callback returned ${callback.status}, private authority returned ${privatePath.status}.`,
          );
          return { origin: preview.sandboxOrigin, get };
        },
        requestModelTurn: (expectedMarker) =>
          probe({
            action: "model-turn",
            url: gatewayUrl,
            apiKey,
            expectedMarker,
          }),
        async assertSecurity() {
          await assertGatewayAuthenticationDenials(probe, {
            url: gatewayUrl,
            validApiKey: apiKey,
          });
          await assertDirectGatewayPeerDenied(
            context,
            topology,
            helpers,
            envoyService,
            publicRouting,
          );
        },
        async assertNodeAuthentication() {
          const name = `${topology.gatewayServiceName}-node`;
          await waitForRoutePolicy(topology, helpers, name, "https");
          await probe({
            action: "node-authentication",
            url: gatewayUrl,
            apiKey,
            gatewayIdentity,
            gatewayIdentityHeader,
          });
        },
        async renewCertificate(verifyOcc) {
          const previous = await gatewayServedCertificate(probe, gatewayUrl);
          const original = await gatewayLeafCertificate(platformNamespace, helpers);
          assert.equal(previous.serialNumber, original.serialNumber);
          // Change the requested lifetime from 90 to 60 days to trigger cert-manager
          // reissuance. Deleting the live Secret withdraws Envoy's HTTPS listener.
          await helpers.kubectl(
            "patch",
            "certificate",
            tlsSecretName,
            "--namespace",
            platformNamespace,
            "--type=merge",
            "--patch",
            JSON.stringify({ spec: { duration: "1440h" } }),
          );
          await verifyOcc();
          const issued = await helpers.waitFor(
            "cert-manager to write a renewed workspace Gateway leaf certificate",
            async () => {
              const candidate = await gatewayLeafCertificate(platformNamespace, helpers);
              assert.equal(
                candidate.uid,
                original.uid,
                "renewal must update the TLS Secret in place",
              );
              return candidate.serialNumber !== previous.serialNumber ? candidate : undefined;
            },
          );
          const next = await helpers.waitFor(
            "Envoy data plane to serve the renewed workspace Gateway leaf certificate",
            async () => {
              const candidate = await gatewayServedCertificate(probe, gatewayUrl);
              return candidate.serialNumber === issued.serialNumber ? candidate : undefined;
            },
          );
          assert.equal(
            next.issuer,
            previous.issuer,
            "renewed workspace Gateway certificate must keep the same configured CA issuer",
          );
          return { previous, next };
        },
        async rotateApiKey(verifyOcc) {
          const oldApiKey = apiKey;
          const newApiKey = randomBytes(32).toString("base64url");
          await applyGatewayApiKeySecret(helpers, platformNamespace, apiKeySecretName, [
            oldApiKey,
            newApiKey,
          ]);
          await helpers.waitFor("Envoy Gateway to accept the staged new API key", async () =>
            assertGatewayApiKeyAccepted(probe, { url: gatewayUrl, apiKey: newApiKey })
              .then(() => true)
              .catch(() => undefined),
          );
          await assertGatewayApiKeyAccepted(probe, { url: gatewayUrl, apiKey: oldApiKey });
          // Switch the mounted entry while retaining the old credential during propagation.
          await applyGatewayApiKeySecret(helpers, platformNamespace, apiKeySecretName, [
            newApiKey,
            oldApiKey,
          ]);
          apiKey = newApiKey;
          await verifyOcc();
          await applyGatewayApiKeySecret(helpers, platformNamespace, apiKeySecretName, apiKey);
          await helpers.waitFor("Envoy Gateway to reject the retired old API key", async () =>
            assertGatewayApiKeyDenied(probe, { url: gatewayUrl, apiKey: oldApiKey })
              .then(() => true)
              .catch(() => undefined),
          );
          await helpers.waitFor("Envoy Gateway to keep accepting the rotated API key", async () =>
            assertGatewayApiKeyAccepted(probe, { url: gatewayUrl, apiKey })
              .then(() => true)
              .catch(() => undefined),
          );
          await helpers.waitFor("OCC API to observe the rotated projected API key", async () =>
            verifyOcc()
              .then(() => true)
              .catch(() => undefined),
          );
        },
      };
    },
  };
}

async function applyGatewayApiKeySecret({ applyManifest }, namespace, name, apiKeys) {
  const values = Array.isArray(apiKeys) ? apiKeys : [apiKeys];
  const entries = values
    .map(
      (value, index) =>
        `  ${index === 0 ? gatewayServiceKeyName : `${gatewayServiceKeyName}-${index}`}: ${yamlScalar(Buffer.from(value).toString("base64"))}`,
    )
    .join("\n");
  await applyManifest(
    `apiVersion: v1
kind: Secret
metadata:
  name: ${name}
  namespace: ${namespace}
type: Opaque
data:
${entries}
`,
    { redactions: values.flatMap((value) => [value, Buffer.from(value).toString("base64")]) },
  );
}

async function ensureCertificateAuthority(namespace, { applyManifest, waitFor, resource }) {
  const caCertPath = nonempty(
    process.env.OCC_TEST_GATEWAY_CA_CERT_PATH ?? process.env.NODE_EXTRA_CA_CERTS,
    "OCC_TEST_GATEWAY_CA_CERT_PATH or NODE_EXTRA_CA_CERTS",
  );
  const caKeyPath = nonempty(
    process.env.OCC_TEST_GATEWAY_CA_KEY_PATH,
    "OCC_TEST_GATEWAY_CA_KEY_PATH",
  );
  const [certificate, key] = await Promise.all([
    readFile(caCertPath, "utf8"),
    readFile(caKeyPath, "utf8"),
  ]);
  const ca = new X509Certificate(certificate);
  await applyManifest(
    `apiVersion: v1
kind: Secret
metadata:
  name: ${caSecretName}
  namespace: ${namespace}
type: kubernetes.io/tls
stringData:
  tls.crt: |
${certificate
  .trimEnd()
  .split("\n")
  .map((line) => `    ${line}`)
  .join("\n")}
  tls.key: |
${key
  .trimEnd()
  .split("\n")
  .map((line) => `    ${line}`)
  .join("\n")}
---
apiVersion: cert-manager.io/v1
kind: Issuer
metadata:
  name: ${caIssuerName}
  namespace: ${namespace}
spec:
  ca:
    secretName: ${caSecretName}
`,
    { redactions: [key] },
  );
  await waitFor("cert-manager CA Issuer readiness", async () => {
    const issuer = await resource("issuer", caIssuerName, namespace);
    return issuer.status?.conditions?.some(
      ({ type, status }) => type === "Ready" && status === "True",
    )
      ? issuer
      : undefined;
  });
  // Expose only the public signing certificate, never the key or an entire host trust bundle.
  return ca.toString();
}

async function ensureGatewayClass({ applyManifest, waitFor, resource }, gatewayClassName) {
  await applyManifest(`apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: ${gatewayClassName}
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
`);
  await waitFor("Envoy GatewayClass acceptance", async () => {
    const gatewayClass = await resource("gatewayclass", gatewayClassName);
    return gatewayClass.status?.conditions?.some(
      ({ type, status }) => type === "Accepted" && status === "True",
    )
      ? gatewayClass
      : undefined;
  });
}

async function clusterPodCidrs({ kubectl }) {
  const nodes = JSON.parse(await kubectl("get", "nodes", "-o", "json")).items;
  const cidrs = nodes
    .flatMap((node) => node.spec?.podCIDRs ?? [node.spec?.podCIDR])
    .filter(Boolean);
  assert.ok(cidrs.length > 0, "The test requires observed Kubernetes Pod CIDRs.");
  return [...new Set(cidrs)];
}

async function waitForEnvoyService(platformNamespace, { resources, waitFor }) {
  return await waitFor("Envoy data-plane Service for workspace Gateway", async () => {
    const services = await resources(
      "services",
      envoyNamespace,
      "-l",
      `gateway.envoyproxy.io/owning-gateway-namespace=${platformNamespace},gateway.envoyproxy.io/owning-gateway-name=${gatewayName}`,
    );
    return services.find((service) => service.spec?.ports?.some(({ port }) => port === 443));
  });
}

async function waitForComputeGatewayRoute(topology, { resource, waitFor }) {
  const expectedMembership = hash(`${topology.platformNamespace}/${gatewayName}`);
  await waitFor("Compute-created tenant namespace gateway membership label", async () => {
    const namespace = await resource("namespace", topology.gatewayPlacement);
    return namespace.metadata?.labels?.["openclaw-enterprise.io/gateway"] === expectedMembership
      ? namespace
      : undefined;
  });
  return waitForRoute(topology, { resource, waitFor }, topology.gatewayServiceName, "https");
}

function belongsToGateway(entry, ref, topology) {
  return (
    entry.controllerName === "gateway.envoyproxy.io/gatewayclass-controller" &&
    ref?.name === gatewayName &&
    ref.namespace === topology.platformNamespace
  );
}

function currentCondition(object, entry, type) {
  return entry?.conditions?.some(
    (condition) =>
      condition.type === type &&
      condition.status === "True" &&
      condition.observedGeneration === object.metadata.generation,
  );
}

async function waitForRoute(topology, { resource, waitFor }, name, section) {
  return waitFor(`Envoy to attach ${name} to ${section} and resolve its backend`, async () => {
    const route = await resource("httproute", name, topology.gatewayPlacement);
    const parent = route.status?.parents?.find(
      (entry) =>
        belongsToGateway(entry, entry.parentRef, topology) &&
        entry.parentRef.sectionName === section,
    );
    return currentCondition(route, parent, "Accepted") &&
      currentCondition(route, parent, "ResolvedRefs")
      ? route
      : undefined;
  });
}

async function waitForRoutePolicy(topology, { resource, waitFor }, name, section) {
  return waitFor(`Envoy to accept the service-key override for ${name}`, async () => {
    const policy = await resource("securitypolicy", name, topology.gatewayPlacement);
    const ancestor = policy.status?.ancestors?.find(
      (entry) =>
        belongsToGateway(entry, entry.ancestorRef, topology) &&
        entry.ancestorRef.sectionName === section,
    );
    assert.ok(
      !currentCondition(policy, ancestor, "Overridden"),
      `a more specific policy overrides ${name}`,
    );
    return currentCondition(policy, ancestor, "Accepted") ? policy : undefined;
  });
}

async function waitForGatewayCertificate(platformNamespace, { resource, waitFor }) {
  return await waitFor("cert-manager workspace Gateway leaf certificate", async () => {
    try {
      const secret = await resource("secret", tlsSecretName, platformNamespace);
      return secret.data?.["tls.crt"] === undefined ? undefined : secret;
    } catch (error) {
      if (/NotFound|not found/i.test(error.stderr ?? error.message)) {
        return undefined;
      }
      throw error;
    }
  });
}

async function gatewayLeafCertificate(platformNamespace, { resource }) {
  const secret = await resource("secret", tlsSecretName, platformNamespace);
  assert.ok(secret.data?.["tls.crt"], "Gateway TLS Secret must contain a leaf certificate");
  const leaf = new X509Certificate(Buffer.from(secret.data["tls.crt"], "base64"));
  return { uid: secret.metadata.uid, serialNumber: leaf.serialNumber };
}

async function waitForGatewayProgrammed(platformNamespace, { resource, waitFor }) {
  return await waitFor("workspace Gateway listener programmed by Envoy", async () => {
    const gateway = await resource("gateway", gatewayName, platformNamespace);
    const programmed = gateway.status?.conditions?.some(
      ({ type, status }) => type === "Programmed" && status === "True",
    );
    const accepted = gateway.status?.listeners?.some(
      (listener) =>
        listener.name === "https" &&
        listener.conditions?.some(({ type, status }) => type === "Accepted" && status === "True"),
    );
    return programmed && accepted ? gateway : undefined;
  });
}

export async function runControllerProbe(topology, input) {
  const kubeconfig = process.env.OCC_TEST_KUBERNETES_KUBECONFIG;
  const context = process.env.OCC_TEST_KUBERNETES_CONTEXT;
  const kubectl = process.env.OCC_KUBECTL_BIN ?? "kubectl";
  assert.ok(topology.controllerApiPod?.metadata?.name, "in-cluster OCC API Pod is required");
  return await new Promise((resolve, reject) => {
    const child = spawn(
      kubectl,
      [
        "--kubeconfig",
        kubeconfig,
        "--context",
        context,
        "exec",
        "-i",
        "--namespace",
        topology.platformNamespace,
        "--container",
        "api",
        topology.controllerApiPod.metadata.name,
        "--",
        "node",
        "/app/apps/controller/gateway-probe.mjs",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve(JSON.parse(stdout));
      } else {
        reject(
          new Error(
            input.action === "browser-boundary"
              ? `in-cluster browser boundary probe failed (${code})`
              : `in-cluster gateway probe failed (${code}): ${stderr}`,
          ),
        );
      }
    });
    child.stdin.once("error", reject);
    child.stdin.end(JSON.stringify(input));
  });
}

async function gatewayServedCertificate(probe, url) {
  return await probe({ action: "certificate", url });
}

async function assertGatewayAuthenticationDenials(probe, { url, validApiKey }) {
  await assertGatewayApiKeyDenied(probe, { url, apiKey: undefined });
  await assertGatewayApiKeyDenied(probe, { url, apiKey: `invalid-${randomUUID()}` });
  await assertGatewayApiKeyDenied(probe, {
    url,
    apiKey: undefined,
    extraHeaders: { [gatewayIdentityHeader]: `spoofed-${randomUUID()}` },
  });
  await assertGatewayApiKeyAccepted(probe, {
    url,
    apiKey: validApiKey,
    extraHeaders: {
      [gatewayIdentityHeader]: `spoofed-${randomUUID()}`,
      "x-real-ip": "127.0.0.1",
      "x-forwarded-for": "127.0.0.1",
      forwarded: "for=127.0.0.1",
      "x-openclaw-scopes": "operator.read",
    },
  });
}

async function assertGatewayApiKeyAccepted(probe, { url, apiKey, extraHeaders = {} }) {
  const hello = await probe({ action: "hello", url, apiKey, extraHeaders });
  assert.equal(hello.auth?.role, "operator");
  assert.ok(hello.auth.scopes.includes("operator.admin"));
  assert.equal(hello.auth.deviceToken, undefined, "trusted proxy must not issue a device token");
}

async function assertGatewayApiKeyDenied(probe, { url, apiKey, extraHeaders = {} }) {
  await assert.rejects(
    () => probe({ action: "hello", url, apiKey, extraHeaders }),
    /\bHTTP (?:401|403)\b|unexpected server response: (?:401|403)/i,
  );
}

// Only the public CA is supplied to the ingress peer. Return response metadata
// without echoing cookies, user content or credentials into test diagnostics.
const publicRequest = `
  const { service, port, hostname, path, ca, marker, method = "GET", authority = hostname } = JSON.parse(process.argv[1]);
  const request = require("node:https").request({
    hostname: service, port, servername: hostname, ca, method, path,
    headers: { host: authority },
  }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { body += chunk; });
    response.once("end", () => console.log(JSON.stringify({
      status: response.statusCode,
      bytes: Buffer.byteLength(body),
      containsDocument: body.includes(marker),
      contentType: response.headers["content-type"],
      csp: response.headers["content-security-policy"],
      setCookie: response.headers["set-cookie"] !== undefined,
    })));
  });
  const timer = setTimeout(() => request.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), 5000);
  request.on("close", () => clearTimeout(timer));
  request.on("error", (error) => console.log(JSON.stringify({error: error.code})));
  request.end();
`;

async function assertDirectGatewayPeerDenied(
  context,
  topology,
  helpers,
  envoyService,
  publicRouting,
) {
  const name = `oce-envoy-denied-${hash(randomUUID())}`;
  const targetHost = nonempty(
    envoyService.spec?.clusterIP,
    "Envoy data-plane Service clusterIP for direct-denial probe",
  );
  const gatewayPodIp = nonempty(topology.gatewayPod.status?.podIP, "native gateway Pod IP");
  await helpers.applyManifest(`apiVersion: v1
kind: Pod
metadata:
  name: ${name}
  namespace: ${topology.platformNamespace}
  labels:
    app.kubernetes.io/name: openclaw-enterprise-denied-client
spec:
  restartPolicy: Never
  containers:
    - name: probe
      image: ${yamlScalar(topology.gatewayImage)}
      imagePullPolicy: IfNotPresent
      command: ["node", "-e"]
      args:
        - |
          const net = require("node:net");
          const denied = (host, port) => new Promise((resolve, reject) => {
            const socket = net.connect(port, host);
            socket.setTimeout(5000, () => { socket.destroy(); resolve(); });
            socket.once("error", resolve);
            socket.once("connect", () => { socket.destroy(); reject(new Error("Unlabeled peer reached " + host + ":" + port)); });
          });
          (async () => {
            await denied(${yamlScalar(targetHost)}, 443);
            await denied(${yamlScalar(gatewayPodIp)}, 8080);
            ${publicRouting === undefined ? "" : `await denied(${yamlScalar(targetHost)}, ${publicRouting.listenerPort});`}
          })().then(() => process.exit(0), (error) => { process.stderr.write(error.message); process.exit(2); });
`);
  context.after(async () => {
    await helpers
      .kubectl(
        "delete",
        "pod",
        name,
        "--namespace",
        topology.platformNamespace,
        "--ignore-not-found=true",
      )
      .catch(() => undefined);
  });
  await helpers.waitFor("unlabeled direct Envoy Gateway peer denial", async () => {
    const pod = await helpers.resource("pod", name, topology.platformNamespace);
    if (pod.status?.phase === "Succeeded") {
      return pod;
    }
    if (pod.status?.phase !== "Failed") {
      return undefined;
    }
    const logs = await helpers
      .kubectl("logs", name, "--namespace", topology.platformNamespace)
      .catch(() => "");
    assert.fail(`unlabeled direct Envoy Gateway peer was not denied: ${logs}`);
  });
}
