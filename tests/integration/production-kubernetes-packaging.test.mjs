import {
  apiAuditSettings,
  chartRuntimeAudit,
} from "../../apps/controller/src/composition/control-plane-audit.ts";
import { readGoogleIdentity } from "../../apps/controller/src/composition/token-service.ts";
import { loadAuditOtlpCollector } from "../../apps/controller/src/worker/audit-otlp-collector.ts";
import { selectedImageMigrationEntry } from "../../scripts/lib/selected-image-migration.ts";
import assert from "node:assert/strict";
import { ConfigurationValidationError } from "../../packages/contracts/src/index.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { commandCalls, writeCommand } from "../helpers/fake-commands.ts";

import {
  renderProductionChart,
  parseProductionChart as resources,
  productionValues as values,
  productionCollectorValues,
  goToolEnvironment,
  renderExecutionChart,
} from "../helpers/production-chart.ts";
import { productionChartRendererRefusalCases } from "../helpers/production-chart-renderer-refusal-cases.ts";
import {
  gatewayRoutingValues,
  gatewaySandboxValues,
  render,
  repositoryCredentialValues,
  tooling,
} from "../helpers/production-chart-network-fixture.ts";
import { findResource } from "../helpers/production-chart-resource.ts";
import {
  productionChartPath,
  productionValuesTemplateArgs,
} from "../helpers/production-values-template.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";

import { createEnvoyWorkspaceGatewayPlan } from "../helpers/envoy-workspace-gateway.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { RecordingContext } from "../conformance/kubernetes-teardown-cases.ts";
import { withBoundedTeardown } from "../helpers/bounded-teardown.ts";
import { withEnvironment } from "../helpers/environment.ts";

import {
  checkGatewayServiceTypes,
  checkRemoteNodeCidrs,
  registerExecutionGatewayHostnameCase,
  registerExecutionPortAndDnsCase,
  registerExistingSecretGatewayTlsCase,
  registerExternalGatewayTrustCase,
  registerProductionGatewayHostnameCase,
  registerProductionGatewayNameCase,
  registerTenantGatewayPortCase,
} from "./production-kubernetes-gateway-contract-cases.ts";
import {
  assertConsoleThemeMounts,
  checkBootstrapKeyYamlScalars,
  checkImageSelectedMigration,
  checkInitializationHookNames,
  checkInstallationNameValues,
  checkNamedYamlScalarValues,
  checkPackagedProductionChart,
  checkProductionExamples,
  checkProductionImageWorkerProbes,
  checkRetiredBootstrapOutputs,
  checkStagedWorkerProbes,
  controlPlaneWorkloads,
  findResourceByComponent,
  registerConsoleThemeValuesCase,
  registerControlPlaneSelectorValuesCase,
  registerNativeAdminAndRuntimeLogCases,
  registerOptionalControlPlaneSelectorsCase,
  registerSandboxIngressCase,
} from "./production-kubernetes-native-access-cases.ts";
import {
  registerDatabaseCaCases,
  registerDedicatedSecretCases,
  registerExecutionClusterSecretCases,
} from "./production-kubernetes-secret-cases.ts";

const execute = promisify(execFile);

test("automatic tenant bindings are opt-in and limit bind authority to the chart roles", async () => {
  // Even outside Kubernetes, invalid endpoint settings must fail before the
  // script tries to load the projected credentials or open a connection.
  const reconcilerScript = fileURLToPath(
    new URL(
      "../../deploy/helm/openclaw-enterprise/files/reconcile-tenant-bindings.mjs",
      import.meta.url,
    ),
  );
  for (const invalid of [
    { KUBERNETES_SERVICE_HOST: "", KUBERNETES_SERVICE_PORT_HTTPS: "443" },
    { KUBERNETES_SERVICE_HOST: "https://example.invalid/", KUBERNETES_SERVICE_PORT_HTTPS: "443" },
    { KUBERNETES_SERVICE_HOST: "10.43.0.1", KUBERNETES_SERVICE_PORT_HTTPS: "65536" },
  ]) {
    await assert.rejects(
      execute(process.execPath, [reconcilerScript], { env: { ...process.env, ...invalid } }),
      /Invalid in-cluster Kubernetes API endpoint/,
    );
  }
  const component = "openclaw-enterprise-tenant-bindings";
  const defaults = await resources((await renderProductionChart()).stdout);
  assert.equal(findResource(defaults, "CronJob", component), undefined);
  const rendered = await resources(
    (
      await renderProductionChart(
        { ...gatewayRoutingValues, "tenantRoleBindings.enabled": true },
        { release: "demo", namespace: "tenant-system" },
      )
    ).stdout,
  );
  const role = findResource(rendered, "ClusterRole", "demo-openclaw-tenant-bindings");
  assert.ok(role);
  assert.deepEqual(role.rules, [
    { apiGroups: [""], resources: ["namespaces"], verbs: ["list"] },
    {
      apiGroups: ["rbac.authorization.k8s.io"],
      resources: ["rolebindings"],
      verbs: ["create", "patch"],
    },
    {
      apiGroups: ["rbac.authorization.k8s.io"],
      resources: ["rolebindings"],
      resourceNames: [
        "openclaw-enterprise-api-secrets",
        "openclaw-enterprise-api-configuration",
        "openclaw-enterprise-worker",
      ],
      verbs: ["get"],
    },
    {
      apiGroups: ["rbac.authorization.k8s.io"],
      resources: ["clusterroles"],
      resourceNames: [
        "demo-openclaw-tenant-api",
        "demo-openclaw-tenant-configuration",
        "demo-openclaw-tenant-worker",
      ],
      verbs: ["bind"],
    },
  ]);
  // Helm must leave the grant to the administrator and preserve both guards on rollback.
  assert.equal(findResource(rendered, "ClusterRoleBinding", role.metadata.name), undefined);
  for (const kind of ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"]) {
    for (const name of [role.metadata.name, role.metadata.name + "-markers"]) {
      const guard = findResource(rendered, kind, name);
      assert.equal(guard?.metadata.annotations?.["helm.sh/resource-policy"], "keep");
    }
  }
  const cron = findResource(rendered, "CronJob", component);
  assert.equal(cron.spec.jobTemplate.spec.template.spec.serviceAccountName, component);
  const network = findResource(rendered, "NetworkPolicy", component);
  assert.deepEqual(network.spec.egress, [
    { to: [{ ipBlock: { cidr: "10.43.0.1/32" } }], ports: [{ protocol: "TCP", port: 443 }] },
  ]);
  await assert.rejects(
    renderProductionChart({ "tenantRoleBindings.enabled": true }),
    /tenantRoleBindings.enabled requires single-cluster managed Namespaces with gatewayRouting.enabled/,
  );
});

test("Only the API Pod receives Google workload identity for a configured provider", async () => {
  const provider =
    "projects/123456/locations/global/workloadIdentityPools/production/providers/kubernetes";
  const rendered = await resources(
    (await renderProductionChart({ "googleWorkloadIdentity.provider": provider })).stdout,
  );
  for (const component of ["api", "worker"]) {
    const deployment = rendered.find(
      (item) =>
        item.kind === "Deployment" && item.metadata.name === "openclaw-enterprise-" + component,
    );
    assert.ok(deployment);
    const pod = deployment.spec.template.spec;
    const volume = pod.volumes.find((item) => item.name === "google-workload-identity");
    if (component === "worker") {
      assert.equal(volume, undefined);
      assert.doesNotMatch(JSON.stringify(pod), /OCC_GOOGLE_|GOOGLE_APPLICATION_CREDENTIALS/);
      continue;
    }
    assert.equal(volume.projected.sources.length, 1);
    const jwt = volume.projected.sources[0].serviceAccountToken;
    assert.equal(jwt.audience, "https://iam.googleapis.com/" + provider);
    const api = pod.containers.find((item) => item.name === "api");
    const mount = api.volumeMounts.find((item) => item.name === volume.name);
    assert.ok(mount.readOnly);
    const setting = api.env.find((item) => item.name === "OCC_GOOGLE_WORKLOAD_IDENTITY_PROVIDER");
    assert.deepEqual(await withEnvironment({ [setting.name]: setting.value }, readGoogleIdentity), {
      provider,
      file: mount.mountPath + "/" + jwt.path,
    });
  }
  assert.doesNotMatch(
    (await renderProductionChart()).stdout,
    /OCC_GOOGLE_WORKLOAD_IDENTITY_PROVIDER|google-workload-identity/,
  );
});

test("Vault login identity mounts only in API and Worker containers", async () => {
  const manifests = await resources(
    (
      await renderProductionChart({
        "installation.provisionSecretStore": false,
        "vaultPrivateStore.enabled": true,
        "vaultPrivateStore.audience": "vault-test",
        "vaultPrivateStore.caConfigMapName": "vault-ca",
      })
    ).stdout,
  );
  // The controller uses Vault directly and needs no private Kubernetes Secret store.
  for (const component of ["api", "worker"]) {
    assert.ok(
      !manifests.some(({ metadata }) => metadata.name === `occ-${component}-installation-secrets`),
    );
  }
  const deployments = manifests.filter((resource) => resource.kind === "Deployment");
  for (const component of ["api", "worker"]) {
    const deployment = deployments.find(
      (resource) => resource.metadata.name === `openclaw-enterprise-${component}`,
    );
    assert.ok(deployment);
    const pod = deployment.spec.template.spec;
    const token = pod.volumes.find(({ name }) => name === "vault-identity");
    assert.deepEqual(token.projected.sources, [
      { serviceAccountToken: { path: "token", audience: "vault-test", expirationSeconds: 3600 } },
    ]);
    assert.equal(pod.volumes.find(({ name }) => name === "vault-ca").configMap.name, "vault-ca");
    const containers = [...(pod.initContainers ?? []), ...pod.containers];
    for (const container of containers) {
      const privateMounts = (container.volumeMounts ?? []).filter(({ name }) =>
        ["vault-identity", "vault-ca"].includes(name),
      );
      assert.equal(privateMounts.length, container.name === component ? 2 : 0);
      assert.ok(privateMounts.every(({ readOnly }) => readOnly));
    }
  }
  const defaults = await resources((await renderProductionChart()).stdout);
  assert.ok(
    defaults
      .filter((resource) => resource.kind === "Deployment")
      .every(
        (resource) =>
          !(resource.spec.template.spec.volumes ?? []).some(
            ({ name }) => name === "vault-identity",
          ),
      ),
  );
  await assert.rejects(
    renderProductionChart({}, { strings: { "vaultPrivateStore.enabled": "false" } }),
    /vaultPrivateStore\.enabled must be a boolean/,
  );
  await assert.rejects(
    renderProductionChart({
      "vaultPrivateStore.enabled": true,
      "vaultPrivateStore.audience": "vault-test",
      "vaultPrivateStore.caConfigMapName": "Invalid_ConfigMap",
    }),
    /vaultPrivateStore\.caConfigMapName must be a Kubernetes resource name/,
  );
  await assert.rejects(
    renderProductionChart({
      "vaultPrivateStore.enabled": true,
      "vaultPrivateStore.audience": "vault-test",
      "vaultPrivateStore.caConfigMapName": "vault-ca",
      "database.caSecretName": "postgres-ca",
      "database.caMountPath": "/etc/openclaw/vault",
    }),
    /database\.caMountPath must be distinct/,
  );
});

test("the chart configures API disclosure independently of private Gateway HTTPS and audit Secrets", async () => {
  const cases = [
    { audit: false, routing: true },
    { audit: true, routing: true, listenerPort: 10445 },
    { audit: true, routing: true, apiPort: 10445, listenerPort: 10446 },
    { audit: true, routing: true, metricsPort: 10445, listenerPort: 10446, strict: true },
    { audit: true, routing: true, apiPort: 10445, metricsPort: 10446, listenerPort: 10447 },
    { audit: true, routing: false, strict: true },
  ];
  for (const { audit, apiPort, metricsPort, routing, listenerPort, strict = false } of cases) {
    const privateAudit = audit && routing;
    const objects = await resources(
      (
        await renderProductionChart(
          {
            ...(routing ? gatewayRoutingValues : {}),
            "controlPlaneAudit.enabled": String(audit),
            ...(strict && { "controlPlaneAudit.requireDisclosureReceipt": "true" }),
            ...(apiPort === undefined ? {} : { "api.port": String(apiPort) }),
            ...(metricsPort === undefined ? {} : { "metrics.port": String(metricsPort) }),
          },
          { isUpgrade: metricsPort !== undefined },
        )
      ).stdout,
    );
    const auditService = objects.find(
      (resource) =>
        resource.kind === "Service" &&
        resource.metadata.name === "openclaw-enterprise-runtime-audit",
    );
    assert.equal(Boolean(auditService), privateAudit);
    for (const component of ["api", "worker"]) {
      const { spec } = findResource(objects, "Deployment", `openclaw-enterprise-${component}`);
      const pod = spec.template.spec;
      const container = pod.containers.find((item) => item.name === component);
      const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]));
      if (component === "api") {
        assert.deepEqual(apiAuditSettings("production", env), {
          controlPlaneAuditEnabled: audit,
          requireDisclosureReceipt: strict,
        });
      } else {
        assert.equal(env.OCC_CONTROL_PLANE_AUDIT_REQUIRE_DISCLOSURE_RECEIPT, undefined);
      }
      const auditConfig = container.env.find((item) => item.name === "OCC_CHART_RUNTIME_AUDIT");
      assert.equal(Boolean(auditConfig), privateAudit);
      const tlsVolume = pod.volumes.find(({ name }) => name === "runtime-audit-tls");
      const caVolume = pod.volumes.find(({ name }) => name === "runtime-audit-ca");
      assert.equal(Boolean(tlsVolume), privateAudit && component === "api");
      assert.equal(Boolean(caVolume), privateAudit && component === "worker");
      if (privateAudit) {
        const config = JSON.parse(auditConfig.value);
        // A Gateway keeps the Service URL in its immutable revision ConfigMap and replay
        // grant. The API Pod listener can move when metrics takes its previous port.
        assert.equal(config.servicePort, 10445);
        assert.equal(config.listenerPort, listenerPort);
        const runtime = chartRuntimeAudit(auditConfig.value);
        assert.equal(
          runtime.endpoint,
          "https://openclaw-enterprise-runtime-audit.openclaw-system.svc:10445/internal/runtime-audit",
        );
        assert.equal(runtime.listenerPort, listenerPort);
        if (metricsPort === 10445 && component === "api") {
          for (const key of ["listenerPort", "servicePort"]) {
            assert.throws(
              () => chartRuntimeAudit(JSON.stringify({ ...config, [key]: 0 })),
              /OCC_CHART_RUNTIME_AUDIT must identify/,
            );
          }
        }
        assert.deepEqual(auditService.spec.ports, [
          { name: "runtime-audit", port: 10445, targetPort: "runtime-audit" },
        ]);
        if (component === "api") {
          const listener = container.ports.find(({ name }) => name === "runtime-audit");
          assert.equal(listener.containerPort, listenerPort);
          assert.equal(
            container.ports.filter(({ containerPort }) => containerPort === listenerPort).length,
            1,
          );
        }
        assert.equal(auditService.spec.type, "ClusterIP");
        const leaf = findResource(objects, "Certificate", "openclaw-enterprise-runtime-audit-tls");
        assert.deepEqual(leaf.spec.dnsNames, [
          `openclaw-enterprise-runtime-audit.${config.namespace}.svc`,
        ]);
        const ingress = findResource(
          objects,
          "NetworkPolicy",
          "openclaw-enterprise-runtime-audit-ingress",
        );
        assert.equal(ingress.spec.ingress.length, 1);
        const peers = ingress.spec.ingress[0].from;
        assert.equal(peers.length, 1);
        assert.deepEqual(ingress.spec.ingress[0].from[0].podSelector.matchLabels, {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/workload-role": "gateway",
        });
        assert.ok(
          ingress.spec.ingress[0].from[0].namespaceSelector.matchLabels[
            "openclaw-enterprise.io/gateway"
          ],
        );
        assert.deepEqual(ingress.spec.ingress[0].ports, [
          { protocol: "TCP", port: "runtime-audit" },
        ]);
        assert.deepEqual(
          tlsVolume?.secret.items ?? caVolume.secret.items,
          component === "api"
            ? [
                { key: "tls.crt", path: "tls.crt" },
                { key: "tls.key", path: "tls.key" },
              ]
            : [{ key: "tls.crt", path: "ca.crt" }],
        );
      }
    }
  }

  // Dotted Helm release names are valid DNS-1123 subdomains; runtime-audit resources carry standard labels.
  const dottedRelease = "openclaw.prod.1";
  const dottedObjects = await resources(
    (
      await renderProductionChart(
        {
          ...gatewayRoutingValues,
          "controlPlaneAudit.enabled": "true",
        },
        { release: dottedRelease },
      )
    ).stdout,
  );
  const dottedApi = findResource(dottedObjects, "Deployment", "openclaw-enterprise-api");
  const dottedConfig = dottedApi.spec.template.spec.containers
    .find((item) => item.name === "api")
    .env.find((item) => item.name === "OCC_CHART_RUNTIME_AUDIT");
  assert.ok(dottedConfig);
  const parsedDotted = chartRuntimeAudit(dottedConfig.value);
  assert.equal(parsedDotted.release, dottedRelease);
  const parsedJson = JSON.parse(dottedConfig.value);
  for (const invalidRelease of ["openclaw..prod", ".openclaw", "openclaw.", "a".repeat(54)]) {
    assert.throws(
      () => chartRuntimeAudit(JSON.stringify({ ...parsedJson, release: invalidRelease })),
      /OCC_CHART_RUNTIME_AUDIT must identify/,
    );
  }
  for (const [kind, name] of [
    ["Issuer", "openclaw-enterprise-runtime-audit-bootstrap"],
    ["Certificate", "openclaw-enterprise-runtime-audit-root"],
    ["Issuer", "openclaw-enterprise-runtime-audit-ca"],
    ["Certificate", "openclaw-enterprise-runtime-audit-tls"],
    ["Service", "openclaw-enterprise-runtime-audit"],
    ["NetworkPolicy", "openclaw-enterprise-runtime-audit-ingress"],
  ]) {
    const resource = findResource(dottedObjects, kind, name);
    assert.equal(resource.metadata.labels["app.kubernetes.io/name"], "openclaw-enterprise", name);
    assert.equal(resource.metadata.labels["app.kubernetes.io/instance"], dottedRelease, name);
    assert.equal(resource.metadata.labels["app.kubernetes.io/component"], "api", name);
  }
  const auditWithDatabaseCa = {
    ...gatewayRoutingValues,
    "controlPlaneAudit.enabled": "true",
    "database.caSecretName": "occ-rds-ca",
    "database.caKey": "ca.pem",
  };
  for (const reservedMount of [
    "/etc/openclaw/runtime-audit-tls",
    "/etc/openclaw/runtime-audit-ca",
  ]) {
    await assert.rejects(
      renderProductionChart({
        ...auditWithDatabaseCa,
        "database.caMountPath": reservedMount,
      }),
      /database\.caMountPath must be distinct/,
    );
  }
  await assert.rejects(
    renderProductionChart({}, { strings: { "controlPlaneAudit.enabled": "false" } }),
    /controlPlaneAudit\.enabled must be a boolean/,
  );
  // controlPlaneAudit.tlsMode: existingSecret omits cert-manager objects while retaining Service, NetworkPolicy, and Secret mounts.
  const existingAudit = await resources(
    (
      await renderProductionChart({
        ...gatewayRoutingValues,
        "gatewayRouting.private.tlsMode": "existingSecret",
        "gatewayRouting.private.tlsSecretName": "occ-private-gateway-tls",
        "gatewayRouting.private.caSecretName": "occ-private-gateway-ca",
        "gatewayRouting.private.caSecretKey": "ca.crt",
        "controlPlaneAudit.enabled": "true",
        "controlPlaneAudit.tlsMode": "existingSecret",
      })
    ).stdout,
  );
  assert.deepEqual(
    existingAudit.filter(({ apiVersion }) => apiVersion?.startsWith("cert-manager.io/")),
    [],
  );
  assert.ok(findResource(existingAudit, "Service", "openclaw-enterprise-runtime-audit"));
  assert.ok(
    findResource(existingAudit, "NetworkPolicy", "openclaw-enterprise-runtime-audit-ingress"),
  );
  const existingAuditApi = findResource(existingAudit, "Deployment", "openclaw-enterprise-api");
  const existingAuditWorker = findResource(
    existingAudit,
    "Deployment",
    "openclaw-enterprise-worker",
  );
  assert.equal(
    existingAuditApi.spec.template.spec.volumes.find(({ name }) => name === "runtime-audit-tls")
      ?.secret?.secretName,
    "openclaw-enterprise-runtime-audit-tls",
  );
  assert.deepEqual(
    existingAuditWorker.spec.template.spec.volumes.find(({ name }) => name === "runtime-audit-ca")
      ?.secret,
    {
      secretName: "openclaw-enterprise-runtime-audit-root",
      defaultMode: 288,
      items: [{ key: "tls.crt", path: "ca.crt" }],
    },
  );
  // Empty string falls back to cert-manager default.
  const emptyModeAudit = await resources(
    (
      await renderProductionChart(
        { ...gatewayRoutingValues, "controlPlaneAudit.enabled": "true" },
        { strings: { "controlPlaneAudit.tlsMode": "" } },
      )
    ).stdout,
  );
  assert.ok(findResource(emptyModeAudit, "Certificate", "openclaw-enterprise-runtime-audit-tls"));
  await assert.rejects(
    renderProductionChart({
      ...gatewayRoutingValues,
      "controlPlaneAudit.enabled": "true",
      "controlPlaneAudit.tlsMode": "bogus",
    }),
    /controlPlaneAudit\.tlsMode must be cert-manager or existingSecret/,
  );
  for (const nonString of ["true", "123"]) {
    await assert.rejects(
      renderProductionChart({ "controlPlaneAudit.tlsMode": nonString }),
      /controlPlaneAudit\.tlsMode must be a string/,
    );
  }
  await assert.rejects(
    renderProductionChart(
      {},
      { strings: { "controlPlaneAudit.requireDisclosureReceipt": "false" } },
    ),
    /controlPlaneAudit\.requireDisclosureReceipt must be a boolean/,
  );
  await assert.rejects(
    renderProductionChart({ "controlPlaneAudit.requireDisclosureReceipt": "null" }),
    /controlPlaneAudit\.requireDisclosureReceipt must be a boolean/,
  );
  // Dedicated audit content encryption Secret mounts only on the API and stays distinct from auth/database Secrets.
  const dedicatedAuditKey = await resources(
    (
      await renderProductionChart({
        "controlPlaneAudit.enabled": "true",
        "controlPlaneAudit.contentEncryptionSecretName": "occ-audit-content",
      })
    ).stdout,
  );
  const apiEnv =
    dedicatedAuditKey
      .find((doc) => doc.kind === "Deployment" && doc.metadata?.name === "openclaw-enterprise-api")
      ?.spec?.template?.spec?.containers?.find((c) => c.name === "api")?.env ?? [];
  const workerEnv =
    dedicatedAuditKey
      .find(
        (doc) => doc.kind === "Deployment" && doc.metadata?.name === "openclaw-enterprise-worker",
      )
      ?.spec?.template?.spec?.containers?.find((c) => c.name === "worker")?.env ?? [];
  assert.deepEqual(
    apiEnv.find((e) => e.name === "OCC_AUDIT_CONTENT_SECRET")?.valueFrom?.secretKeyRef,
    { name: "occ-audit-content", key: "secret" },
  );
  assert.deepEqual(
    apiEnv.find((e) => e.name === "OCC_AUDIT_CONTENT_PREVIOUS_SECRETS")?.valueFrom?.secretKeyRef,
    { name: "occ-audit-content", key: "previous-secrets", optional: true },
  );
  assert.equal(
    workerEnv.some((e) => e.name === "OCC_AUDIT_CONTENT_SECRET"),
    false,
  );
  await assert.rejects(
    renderProductionChart({
      "controlPlaneAudit.contentEncryptionSecretName": "occ-auth",
    }),
    /controlPlaneAudit\.contentEncryptionSecretName must name a dedicated Secret/,
  );
  await assert.rejects(
    renderProductionChart({
      "controlPlaneAudit.contentEncryptionSecretName": "Invalid_Secret",
    }),
    /controlPlaneAudit\.contentEncryptionSecretName must be a Kubernetes resource name/,
  );
  await assert.rejects(
    renderProductionChart({
      "controlPlaneAudit.contentEncryptionSecretName": "occ-audit-content",
      "controlPlaneAudit.contentEncryptionPreviousSecretsKey": "secret",
    }),
    /contentEncryptionPreviousSecretsKey must differ/,
  );
});

const auditExportValues = {
  "controlPlaneAudit.enabled": true,
  "controlPlaneAudit.otlpExport.enabled": true,
  "controlPlaneAudit.otlpExport.endpoint": "https://collector.example.test:4318/v1/logs",
  "controlPlaneAudit.otlpExport.certSha256": "ab".repeat(32),
  "controlPlaneAudit.otlpExport.tokenSecretName": "audit-token",
  "controlPlaneAudit.otlpExport.tokenSecretKey": "collector.token",
};

test("Helm projects Agent audit export only into the Worker", tooling, async (t) => {
  const directory = await temporaryDirectory(t, "helm-audit-export-");
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-test-token\n", { mode: 0o600 });
  const { certPath } = await selfSigned(directory, { name: "ca" });

  // The broker runs alongside a restartable Worker init container on this upgrade.
  for (const withCa of [false, true]) {
    const options = { isUpgrade: withCa };
    const site = {
      "controlPlaneAudit.enabled": true,
      ...(withCa && {
        ...gatewayRoutingValues,
        ...repositoryCredentialValues,
        "repositoryCredentials.serviceName": "git",
      }),
    };
    const legacy = await renderProductionChart(site, options);
    const disabled = await renderProductionChart(
      { ...site, "controlPlaneAudit.otlpExport.enabled": false },
      options,
    );
    assert.equal(disabled.stdout, legacy.stdout);
    assert.doesNotMatch(legacy.stdout, /OCC_AUDIT_OTLP_|audit-otlp/);

    // Hyphens and xn-- inside a label are ordinary ASCII, not an A-label prefix.
    const endpoint = withCa
      ? "https://otel-edge.relayxn--a.svc.cluster.local/v1/logs"
      : auditExportValues["controlPlaneAudit.otlpExport.endpoint"];
    const pin = auditExportValues["controlPlaneAudit.otlpExport.certSha256"];
    const enabled = await renderProductionChart(
      {
        ...site,
        ...auditExportValues,
        "controlPlaneAudit.otlpExport.endpoint": endpoint,
        ...(withCa && {
          "controlPlaneAudit.otlpExport.caSecretName": "public-roots",
          "controlPlaneAudit.otlpExport.caSecretKey": "bundle.pem",
        }),
      },
      options,
    );
    const objects = await resources(enabled.stdout);
    const pod = deploymentPodSpec(objects, "worker");
    const worker = [...pod.containers, ...(pod.initContainers ?? [])].find(
      ({ name }) => name === "worker",
    );
    const variables = worker.env.filter(({ name }) => name.startsWith("OCC_AUDIT_OTLP_"));
    const env = Object.fromEntries(variables.map(({ name, value }) => [name, value]));
    assert.deepEqual(env, {
      OCC_AUDIT_OTLP_ENDPOINT: endpoint,
      OCC_AUDIT_OTLP_CERT_SHA256: pin,
      OCC_AUDIT_OTLP_TOKEN_FILE: "/etc/openclaw/audit-otlp/token",
      ...(withCa && { OCC_AUDIT_OTLP_CA_FILE: "/etc/openclaw/audit-otlp/ca.crt" }),
    });
    assert.equal(variables.length, Object.keys(env).length);
    const mount = worker.volumeMounts.find(({ name }) => name === "audit-otlp");
    // Mount the directory, not a subPath that freezes the token at Pod creation.
    assert.deepEqual(mount, {
      name: "audit-otlp",
      mountPath: "/etc/openclaw/audit-otlp",
      readOnly: true,
    });
    const volume = pod.volumes.find(({ name }) => name === mount.name);
    const sources = [
      { secret: { name: "audit-token", items: [{ key: "collector.token", path: "token" }] } },
    ];
    if (withCa) {
      sources.push({
        secret: { name: "public-roots", items: [{ key: "bundle.pem", path: "ca.crt" }] },
      });
    }
    assert.deepEqual(volume, { name: mount.name, projected: { defaultMode: 0o440, sources } });

    // Relocate only the two files. Loading computes the approval binding without sending.
    const collector = await loadAuditOtlpCollector(
      {
        ...env,
        OCC_AUDIT_OTLP_TOKEN_FILE: tokenFile,
        ...(withCa && { OCC_AUDIT_OTLP_CA_FILE: certPath }),
      },
      "production",
    );
    assert.equal(
      collector?.destinationId,
      createHash("sha256")
        .update(endpoint + "\n" + pin)
        .digest("hex"),
    );

    // Every other field must match, including API, broker, Jobs, RBAC and network policies.
    worker.env = worker.env.filter((item) => !variables.includes(item));
    worker.volumeMounts = worker.volumeMounts.filter((item) => item !== mount);
    pod.volumes = pod.volumes.filter((item) => item !== volume);
    assert.deepEqual(objects, await resources(legacy.stdout));
  }
});

test("Helm rejects inconsistent or unsupported Agent audit export settings", tooling, async () => {
  const block = "controlPlaneAudit.otlpExport";
  for (const field of ["enabled", "endpoint", "certSha256", "tokenSecretName", "tokenSecretKey"]) {
    await assert.rejects(
      renderProductionChart(auditExportValues, { omit: [block + "." + field] }),
      ({ stderr }) => stderr.includes("otlpExport") && stderr.includes(field),
    );
  }
  for (const endpoint of [
    "http://otel.example/v1/logs",
    "https://otel.example/v1/traces",
    "https://otel.example/v1/logs?",
    "https://otel.example:443/v1/logs",
    "https://otel.example:0/v1/logs",
    "https://otel.example:080/v1/logs",
    "https://otel.example:65536/v1/logs",
    "https://OTEL.example/v1/logs",
    "https://worker.localhost/v1/logs",
    "https://localhost/v1/logs",
    "https://127.0.0.1/v1/logs",
    "https://127.1/v1/logs",
    "https://host.0x7f/v1/logs",
  ]) {
    await assert.rejects(
      renderProductionChart({ ...auditExportValues, [block + ".endpoint"]: endpoint }),
      ({ stderr }) => stderr.includes("otlpExport.endpoint"),
      endpoint,
    );
  }
  // The Helm option excludes the reserved prefix even for valid A-labels.
  for (const host of [
    "xn--a.example.invalid",
    "audit.xn--a.example.invalid",
    "xn--bcher-kva.example.invalid",
    "logs.example.xn--bcher-kva",
  ]) {
    await assert.rejects(
      renderProductionChart({
        ...auditExportValues,
        [block + ".endpoint"]: `https://${host}/v1/logs`,
      }),
      ({ stderr }) =>
        stderr.includes("otlpExport.endpoint") && stderr.includes("xn--") && !stderr.includes(host),
    );
  }
  const ca = { [block + ".caSecretName"]: "public-roots", [block + ".caSecretKey"]: "ca.pem" };
  for (const [overrides, reason] of [
    [{ "controlPlaneAudit.enabled": false }, "requires controlPlaneAudit.enabled"],
    [{ [block + ".enabled"]: false }, "otlpExport.enabled"],
    [{ [block + ".headers"]: "unsupported" }, "headers"],
    [{ [block + ".certSha256"]: "AB".repeat(32) }, "certSha256"],
    [{ [block + ".tokenSecretName"]: "INVALID" }, "Kubernetes resource name"],
    [{ [block + ".tokenSecretKey"]: "../token" }, "Kubernetes Secret key"],
    [{ [block + ".caSecretName"]: "roots" }, "caSecretKey"],
    [{ [block + ".caSecretKey"]: "ca.pem" }, "caSecretName"],
    [{ ...ca, [block + ".caSecretName"]: "audit-token" }, "dedicated Secret"],
    [{ ...ca, [block + ".caSecretName"]: "occ-database" }, "dedicated Secret"],
    [{ [block + ".tokenSecretName"]: "occ-auth" }, "dedicated Secret"],
    // The upgrade no longer mounts bootstrap credentials, but the Secret can still exist.
    [{ [block + ".tokenSecretName"]: "occ-bootstrap-credentials" }, "dedicated Secret"],
    [{ ...ca, [block + ".caSecretName"]: "occ-bootstrap-credentials" }, "caSecretName"],
    [{ ...ca, [block + ".caSecretKey"]: "..data" }, "Kubernetes Secret key"],
    [{ "backend.openshell.oidcSecretName": "audit-token" }, "dedicated Secret"],
    [
      {
        "backend.openshell.caSecretName": "external-ca",
        "backend.openshell.caFilePath": "/etc/openclaw/audit-otlp/roots.pem",
      },
      "backend.openshell.caFilePath",
    ],
    [
      { "database.caSecretName": "rds-ca", "database.caMountPath": "/etc/openclaw/./audit-otlp/" },
      "database.caMountPath",
    ],
  ]) {
    await assert.rejects(
      renderProductionChart({ ...auditExportValues, ...overrides }, { isUpgrade: true }),
      ({ stderr }) => stderr.includes(reason),
      JSON.stringify(overrides),
    );
  }
  await assert.rejects(
    renderProductionChart({}, { strings: { [block + ".enabled"]: "false" } }),
    ({ stderr }) => stderr.includes("otlpExport") && stderr.includes("boolean"),
  );
});

test("Helm rejects the retired OpenShell network audit exporter before installation or upgrade", async () => {
  const exporter = { "controlPlaneAudit.openShellExporterSecret": "exporter-secret" };
  const retired = /controlPlaneAudit\.openShellExporterSecret is retired/;
  await assert.rejects(renderProductionChart(exporter), retired);
  // An upgrade with the former exporter settings must fail before changing workloads.
  await assert.rejects(
    renderProductionChart(
      { ...gatewayRoutingValues, ...exporter, "controlPlaneAudit.enabled": "true" },
      { isUpgrade: true },
    ),
    retired,
  );
});

test("console themes mount only on the API and restart it when the checksum changes", async () => {
  const defaults = await resources((await renderProductionChart()).stdout);
  const themed = await resources(
    (
      await renderProductionChart({
        "api.consoleTheme.configMapName": "console-branding",
        "api.consoleTheme.checksum": "revision-two",
      })
    ).stdout,
  );
  assertConsoleThemeMounts(defaults, themed);
});
const repository = fileURLToPath(new URL("../../", import.meta.url));
const controllerRequire = createRequire(
  new URL("../../apps/controller/package.json", import.meta.url),
);
const { loadYaml } = controllerRequire("@kubernetes/client-node");
const productionExamples = new URL("../../deploy/examples/production/", import.meta.url);
const helm = process.env.OCC_HELM_BIN ?? "helm";
const chatgptValues = {
  "backend.chatgpt.enabled": "true",
};
const channelEgressValues = {
  "channelEgress.enabled": "true",
  "channelEgress.excludedCidrs[0]": "10.0.0.0/8",
};
const externalGatewayRoutingValues = {
  ...gatewayRoutingValues,
  "gatewayRouting.private.hostname": "agents.example.internal",
  "gatewayRouting.private.issuerRef.name": "occ-private-issuer",
};
const agentNativeAdminValues = {
  ...gatewayRoutingValues,
  "agentNativeAdmin.enabled": "true",
  "agentNativeAdmin.domain": "agents.example.invalid",
};
const sandboxValues = { ...agentNativeAdminValues, ...gatewaySandboxValues };
const googleLoginValues = {
  "auth.google.enabled": "true",
  "auth.recoveryUserId": "Xk3u9pQ2rT7vW1yZ",
};
const trustedProxyValues = {
  "api.trustedProxy.preset": "ingress-nginx",
  "api.trustedProxy.cidrs[0]": "10.42.0.0/16",
};
const databaseCaValues = {
  "database.caSecretName": "occ-rds-ca",
  "database.caKey": "ca.pem",
  "database.caMountPath": "/etc/openclaw/database-ca",
};
const controlPlaneSelectorValues = {
  "controlPlane.nodeSelector.oce-role": "control",
};

async function renderObjects(overrides = {}, options = {}) {
  return resources((await render(overrides, options)).stdout);
}

registerConsoleThemeValuesCase();

const stringNameDatabaseCa = {
  "database.caSecretName": "occ-database-ca-test",
  "database.caKey": "ca.pem",
  "database.caMountPath": "/etc/openclaw/database-ca",
};
const executionClusterValues = {
  "gatewayRouting.private.hostname": "private.example.test",
  "executionCluster.enabled": "true",
  "executionCluster.apiKubeconfigSecretName": "execution-api",
  "executionCluster.workerKubeconfigSecretName": "execution-worker",
};
const stringNameCaValues = {
  database: stringNameDatabaseCa,
  oidc: {
    ...stringNameDatabaseCa,
    "auth.oidc.enabled": "true",
    "auth.recoveryUserId": "recovery-admin_1",
    "auth.oidc.issuer": "https://tenant.idp.example.test/",
    "auth.oidc.authorizationUrl": "https://tenant.idp.example.test/authorize",
    "auth.oidc.tokenUrl": "https://tenant.idp.example.test/oauth/token",
    "auth.oidc.jwksUrl": "https://tenant.idp.example.test/.well-known/jwks.json",
    "auth.oidc.secretName": "oidc-client",
    "auth.oidc.clientIdKey": "client-id",
    "auth.oidc.clientSecretKey": "client-secret",
    "auth.oidc.caSecretName": "oidc-ca",
    "auth.oidc.caSecretKey": "ca.crt",
  },
  execution: executionClusterValues,
};

test(
  "operator-named Secrets, keys and namespaces reject YAML booleans and numbers",
  tooling,
  async () => {
    await checkNamedYamlScalarValues(stringNameCaValues);
  },
);

test(
  "Helm DNS grants preserve configured peers and admit OpenShift backend ports",
  tooling,
  async () => {
    const dnsValues = {
      "dns.namespace": "openshift-dns",
      "dns.podLabels.k8s-app": "null",
      "dns.podLabels.dns\\.operator\\.openshift\\.io/daemonset-dns": "default",
    };
    const dnsArguments = Object.entries(dnsValues).flatMap(([key, value]) => [
      "--set",
      `${key}=${value}`,
    ]);
    // Render each shipped chart with a nondefault DNS peer; these checks do not prove CNI enforcement.
    const charts = [
      {
        objects: await renderObjects({
          ...dnsValues,
          ...productionCollectorValues,
          ...channelEgressValues,
          ...gatewayRoutingValues,
        }),
        policies: [
          "openclaw-enterprise-dependency-egress",
          "oce-bootstrap-isolation",
          "openclaw-enterprise-collector-egress",
          "openclaw-channel-egress-fleet",
          `oce-${routeNamespaceLabel("openclaw-system", "oce-agent-gateways")}-envoy-dataplane`,
        ],
      },
      {
        objects: await resources((await renderExecutionChart(...dnsArguments)).stdout),
        policies: ["oce-harness-proxy"],
      },
      {
        objects: await resources(
          (
            await execute(
              helm,
              [
                "template",
                "demo",
                "deploy/helm/openclaw-observability-demo",
                "--set",
                "occ.namespace=openclaw-system",
                "--set",
                "occ.release=oce",
                "--set",
                "cluster.cidrs[0]=10.43.0.1/32",
                "--set",
                "grafana.adminSecretName=grafana-admin",
                ...dnsArguments,
              ],
              { cwd: repository, env: goToolEnvironment(), maxBuffer: 2_000_000 },
            )
          ).stdout,
        ),
        policies: ["demo-dns"],
      },
    ];
    for (const { objects, policies } of charts) {
      for (const name of policies) {
        const policy = findResource(objects, "NetworkPolicy", name);
        assert.ok(policy, name);
        assert.deepEqual(
          policy.spec.egress[0],
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "openshift-dns" },
                },
                podSelector: {
                  matchLabels: { "dns.operator.openshift.io/daemonset-dns": "default" },
                },
              },
            ],
            ports: [
              { protocol: "UDP", port: 53 },
              { protocol: "TCP", port: 53 },
              { protocol: "UDP", port: 5353 },
              { protocol: "TCP", port: 5353 },
            ],
          },
          name,
        );
      }
    }
  },
);

registerSandboxIngressCase(sandboxValues);

// Evaluate the selector-only, numeric-port ingress rules rendered by this chart.
// This checks additive policy semantics, not live CNI enforcement.
function matchesPolicySelector(selector = {}, labels = {}) {
  const expressions = (selector.matchExpressions ?? []).map(({ key, operator }) => {
    assert.equal(operator, "Exists", "Extend the evaluator for new selector operators");
    return Object.hasOwn(labels, key);
  });
  return (
    Object.entries(selector.matchLabels ?? {}).every(([key, value]) => labels[key] === value) &&
    expressions.every(Boolean)
  );
}

function chartAllowsIngress(objects, destination, source, port, protocol = "TCP") {
  const policies = objects.filter(
    (object) =>
      object.kind === "NetworkPolicy" &&
      object.spec.policyTypes.includes("Ingress") &&
      (object.metadata.namespace ?? "openclaw-system") === destination.namespace &&
      matchesPolicySelector(object.spec.podSelector, destination.labels),
  );
  return (
    policies.length === 0 ||
    policies.some((policy) =>
      (policy.spec.ingress ?? []).some(
        (rule) =>
          (!rule.ports?.length ||
            rule.ports.some(
              (entry) =>
                (entry.port === undefined || entry.port === port) &&
                (entry.protocol ?? "TCP") === protocol,
            )) &&
          (!rule.from?.length ||
            rule.from.some((peer) => {
              assert.equal(peer.ipBlock, undefined, "Only selector peers are supported");
              const namespaceMatches =
                peer.namespaceSelector === undefined
                  ? peer.podSelector === undefined || source.namespace === destination.namespace
                  : matchesPolicySelector(peer.namespaceSelector, source.namespaceLabels);
              return namespaceMatches && matchesPolicySelector(peer.podSelector, source.labels);
            })),
      ),
    )
  );
}

registerTenantGatewayPortCase();

registerExecutionClusterSecretCases({
  render,
  executionClusterValues,
  chatgptValues,
  googleLoginValues,
  databaseCaValues,
  sandboxValues,
  gatewayRootSecret: rootSecretName("openclaw-system", "oce-agent-gateways"),
});

test("the chart refuses cluster API ports NetworkPolicy cannot use", tooling, async () => {
  for (const port of ["0", "010", "65536", "9.5"]) {
    await assert.rejects(
      render({ "cluster.port": port }),
      /cluster\.port must be an integer TCP port/,
    );
  }
  await assert.rejects(
    render({}, { strings: { "cluster.port": "9223372036854775808" } }),
    /cluster\.port must be an integer TCP port/,
  );
});

function routeNamespaceLabel(namespace, gatewayName) {
  return createHash("sha256").update(`${namespace}/${gatewayName}`).digest("hex").slice(0, 12);
}

function envoyNetworkPolicyName(releaseName, namespace, gatewayName) {
  return `${releaseName.slice(0, 34).replace(/[-.]+$/, "")}-${routeNamespaceLabel(
    namespace,
    gatewayName,
  )}-envoy-dataplane`;
}

function gatewayServiceName(namespace, gatewayName) {
  return `occ-gateway-${routeNamespaceLabel(namespace, gatewayName)}`;
}

function defaultGatewayHostname(namespace, gatewayName, envoyNamespace = "envoy-gateway-system") {
  return `${gatewayServiceName(namespace, gatewayName)}.${envoyNamespace}.svc`;
}

function rootSecretName(namespace, gatewayName) {
  return `${gatewayServiceName(namespace, gatewayName)}-root`;
}

function tenantApiRules() {
  return [
    {
      apiGroups: [""],
      resources: ["secrets"],
      verbs: ["get", "create", "update", "patch", "delete"],
    },
    {
      apiGroups: ["apps"],
      resources: ["deployments"],
      verbs: ["list"],
    },
    {
      apiGroups: [""],
      resources: ["pods"],
      verbs: ["get", "list"],
    },
    {
      apiGroups: [""],
      resources: ["pods/proxy"],
      verbs: ["get"],
    },
    ...runtimeLogRules,
  ];
}

// Runtime log reads: added by agentRuntimeLogs.enabled (default true), never cluster-bound.
const runtimeLogRules = [
  { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
  { apiGroups: [""], resources: ["events"], verbs: ["get", "list"] },
];

test(
  "production native examples satisfy the current Helm, Installation, and PVC schemas",
  tooling,
  async (t) => {
    await checkProductionExamples(t, productionExamples, ConfigurationValidationError);
  },
);

registerProductionGatewayHostnameCase(sandboxValues);

function renderProductionValuesExample(extraArgs, options = {}) {
  return execute(helm, productionValuesTemplateArgs(productionChartPath, extraArgs), {
    cwd: repository,
    env: goToolEnvironment(),
    ...options,
  });
}

registerProductionGatewayNameCase(renderProductionValuesExample);

test(
  "the execution chart refuses a harness Gateway name or Envoy namespace Compute refuses",
  tooling,
  async () => {
    const template = (field, value) =>
      renderExecutionChart("--set-string", `routing.${field}=${value}`);
    // Compute validateGatewayName: a DNS subdomain, at most 63 characters (a label value).
    for (const gatewayName of ["Bad_Name", "-gateways", "gateways-", "a..b", "a".repeat(64)]) {
      await assert.rejects(
        template("gatewayName", gatewayName),
        /routing\.gatewayName must be a DNS-safe Kubernetes resource name of at most 63 characters/,
        gatewayName,
      );
    }
    // Compute isKubernetesNamespaceName: a DNS label, at most 63 characters, no dots.
    for (const envoyNamespace of ["Envoy", "envoy.system", "-envoy", "envoy-", "a".repeat(64)]) {
      await assert.rejects(
        template("envoyNamespace", envoyNamespace),
        /routing\.envoyNamespace must be a Kubernetes namespace name \(a DNS label of at most 63 characters\)/,
        envoyNamespace,
      );
    }
    for (const gatewayName of ["gateways.example", "a".repeat(63)]) {
      const gateways = await resources((await template("gatewayName", gatewayName)).stdout);
      assert.equal(
        gateways.find((object) => object.kind === "Gateway")?.metadata.name,
        gatewayName,
      );
    }
    const envoyNamespace = "a".repeat(63);
    const envoy = await resources((await template("envoyNamespace", envoyNamespace)).stdout);
    assert.ok(envoy.some((object) => object.metadata?.namespace === envoyNamespace));
  },
);

test("production Helm values example renders the backendless default chart", tooling, async () => {
  const { stdout } = await renderProductionValuesExample([], { maxBuffer: 2_000_000 });
  const objects = await resources(stdout);
  const { initialization, api, worker } = controlPlaneWorkloads(objects);
  assert.ok(initialization);
  for (const workload of [initialization, api, worker]) {
    assert.deepEqual(workload.spec.template.spec.nodeSelector, { "oce-role": "control" });
    assert.equal(workload.spec.template.spec.enableServiceLinks, false);
  }
  assert.deepEqual(worker.spec.strategy, {
    type: "RollingUpdate",
    rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" },
  });
  // Session admission and sign-in limits are process-local: never overlap two API Pods.
  assert.deepEqual(api.spec.strategy, { type: "Recreate" });
  for (const workload of [api, worker]) {
    const env = workload.spec.template.spec.containers[0].env;
    assert.ok(!env.some(({ name }) => /^OCC_AUTH_(GITHUB|GOOGLE)_/.test(name)));
  }
  assert.ok(
    !objects.some(({ metadata }) => /-api-(google|oidc)-login-egress$/.test(metadata.name)),
  );
  assert.ok(
    initialization.spec.template.spec.volumes.some(
      ({ name, secret }) => name === "database-ca" && secret?.secretName === "occ-rds-ca",
    ),
  );
  assert.equal(objects.filter(({ kind }) => kind === "Secret").length, 0);
  assert.ok(!objects.some(({ metadata }) => metadata.name.endsWith("-api-chatgpt-egress")));
});

test(
  "initialization hooks fit Kubernetes Job names for valid Helm release names",
  tooling,
  async (t) => {
    await checkInitializationHookNames(t);
  },
);

test("production settings coexist in fresh and upgrade chart renders", tooling, async () => {
  const settings = {
    ...agentNativeAdminValues,
    "agentNativeAdmin.gitCoauthor": "true",
    "installation.attemptId": "eac2f079-cff2-4488-8e2e-3322df9b0bd6",
    "installation.upgradeAttemptId": "df44c039-3515-4d0e-b2eb-759e177f1ff5",
    ...repositoryCredentialValues,
    "repositoryCredentials.serviceName": "git",
    ...channelEgressValues,
  };
  // An image upgrade must still render the operator's broker, routing and proxy
  // settings together; testing each feature separately would miss conflicts.
  for (const isUpgrade of [false, true]) {
    const controllerImage = isUpgrade
      ? `registry.example.invalid/controller@sha256:${"c".repeat(64)}`
      : values["images.controller"];
    const objects = await renderObjects(
      {
        ...settings,
        "images.controller": controllerImage,
        // Upgrades must render without the install-only Secret reference.
        ...(isUpgrade ? { "bootstrap.credentials.secretName": "" } : {}),
      },
      { isUpgrade },
    );
    // Recovery joins the submitted attempt to all live hooks and its owned Pod;
    // install-only attribution remains separate when both values are retained.
    for (const hook of objects.filter((object) => object.metadata.annotations?.["helm.sh/hook"])) {
      assert.equal(
        hook.metadata.annotations["openclaw.dev/upgrade-attempt"],
        isUpgrade ? settings["installation.upgradeAttemptId"] : undefined,
      );
    }
    const initializer = objects.find(({ kind }) => kind === "Job");
    assert.equal(
      initializer.metadata.annotations["openclaw.dev/installation-attempt"],
      isUpgrade ? undefined : settings["installation.attemptId"],
    );
    assert.equal(
      initializer.spec.template.metadata.annotations?.["openclaw.dev/upgrade-attempt"],
      isUpgrade ? settings["installation.upgradeAttemptId"] : undefined,
    );
    const initializerPod = initializer.spec.template.spec;
    assert.equal(initializerPod.enableServiceLinks, false);
    assert.equal(
      initializerPod.volumes.some(({ name }) => name === "bootstrap-credentials"),
      !isUpgrade,
    );
    assert.equal(
      initializerPod.containers[0].env.some(
        ({ name }) => name === "OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE",
      ),
      !isUpgrade,
    );
    const apiPod = deploymentPodSpec(objects, "api");
    assert.equal(apiPod.enableServiceLinks, false);
    const api = apiPod.containers[0];
    assert.equal(api.image, controllerImage);
    assert.equal(
      api.env.some(({ name }) => name === "OCC_CHANNEL_DIRECTORY_PROXY_URL"),
      false,
    );
    assert.deepEqual(
      api.env.find(({ name }) => name === "OCC_AGENT_NATIVE_ADMIN_ENABLED"),
      { name: "OCC_AGENT_NATIVE_ADMIN_ENABLED", value: "true" },
    );
    assert.deepEqual(
      api.env.find(({ name }) => name === "OCC_AGENT_NATIVE_ADMIN_GIT_COAUTHOR_ENABLED"),
      { name: "OCC_AGENT_NATIVE_ADMIN_GIT_COAUTHOR_ENABLED", value: "true" },
    );
    const workerPod = deploymentPodSpec(objects, "worker");
    assert.equal(workerPod.enableServiceLinks, false);
    const broker = workerPod.containers.find(({ name }) => name === "repository-credentials");
    assert.deepEqual(broker.args, [
      "--public-origin",
      "https://git.openclaw-system.svc.cluster.local",
      "--backend-id",
      "github-primary",
      "--authority",
      "prepared-git",
    ]);
    assert.ok(objects.some(({ kind }) => kind === "Gateway"));
    assert.ok(objects.some(({ kind }) => kind === "EnvoyProxy"));
    assert.ok(objects.some(({ kind, metadata }) => kind === "Service" && metadata.name === "git"));
  }
});

test("upgrades ignore the bootstrap output settings earlier charts required", tooling, async () => {
  await checkRetiredBootstrapOutputs();
});

test(
  "packaged production chart keeps the OCE version and rendered resources",
  tooling,
  async () => {
    await checkPackagedProductionChart();
  },
);

registerOptionalControlPlaneSelectorsCase();

test("Installation checksum rolls only its consumers", tooling, async () => {
  const checksum = "c".repeat(64);
  const before = await renderObjects(channelEgressValues);
  const after = await renderObjects({
    ...channelEgressValues,
    "controlPlane.installationChecksum": checksum,
  });
  const check = findResource(
    after,
    "Job",
    "oce-initialization",
  ).spec.template.spec.initContainers.find(({ name }) => name === "installation-check");
  assert.equal(check.env.find(({ name }) => name === "OCC_INSTALLATION_CHECKSUM")?.value, checksum);
  for (const component of ["api", "worker"]) {
    const deployment = findResource(after, "Deployment", `openclaw-enterprise-${component}`);
    const controller = deployment.spec.template.spec.containers.find(
      ({ name }) => name === component,
    );
    assert.equal(
      controller.env.find(({ name }) => name === "OCC_INSTALLATION_CHECKSUM")?.value,
      checksum,
    );
    assert.equal(
      deployment.spec.template.metadata.annotations["openclaw.dev/installation-checksum"],
      checksum,
    );
  }
  const proxyName = "openclaw-channel-egress";
  assert.deepEqual(
    findResource(after, "EnvoyProxy", proxyName).spec,
    findResource(before, "EnvoyProxy", proxyName).spec,
  );
  for (const invalid of ["not-a-checksum", "c".repeat(63), "c".repeat(65), "C".repeat(64)]) {
    await assert.rejects(
      render({ "controlPlane.installationChecksum": invalid }),
      /must be an empty string or a lowercase SHA-256 digest/,
      invalid,
    );
  }
});

registerNativeAdminAndRuntimeLogCases(agentNativeAdminValues, runtimeLogRules);

test(
  "repository credential Helm packaging keeps App keys in the worker and TLS in the sender",
  tooling,
  async () => {
    const { stdout } = await render(repositoryCredentialValues);
    const objects = await resources(stdout);
    const named = (kind, name) => findResource(objects, kind, name);
    const api = named("Deployment", "openclaw-enterprise-api");
    const worker = named("Deployment", "openclaw-enterprise-worker");
    const workerPod = worker.spec.template.spec;
    const controller = workerPod.initContainers.find(({ name }) => name === "worker");
    const service = workerPod.containers.find(({ name }) => name === "repository-credentials");
    const mounts = (container) => container.volumeMounts.map(({ name }) => name);

    // The controller image aliases /var/run to /run; parent mounts can hide the shared socket.
    const workerMounts = controller.volumeMounts.map(({ name, mountPath }) => ({
      name,
      path: mountPath.replace(/^\/var\/run(?=\/|$)/, "/run").replace(/\/$/, ""),
    }));
    for (let index = 0; index < workerMounts.length; index += 1) {
      const current = workerMounts[index];
      for (const other of workerMounts.slice(index + 1)) {
        assert.ok(
          current.path !== other.path &&
            !current.path.startsWith(`${other.path}/`) &&
            !other.path.startsWith(`${current.path}/`),
          `worker mounts ${current.name} and ${other.name} overlap after /var/run resolution`,
        );
      }
    }
    const readinessMount = controller.volumeMounts.find(({ name }) => name === "worker-readiness");
    assert.equal(readinessMount.readOnly, undefined);
    assert.equal(
      controller.env.find(({ name }) => name === "OCC_WORKER_READINESS_PATH").value,
      `${readinessMount.mountPath}/ready`,
    );

    // Kubernetes rejects named container ports longer than 15 characters during admission.
    for (const object of objects) {
      const pod = object.spec?.template?.spec;
      for (const container of [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])]) {
        for (const port of container.ports ?? []) {
          if (port.name !== undefined) {
            assert.ok(
              port.name.length <= 15,
              `${object.metadata.name}/${container.name} port name exceeds 15 characters`,
            );
          }
        }
      }
    }

    // The only Kubernetes token in the shared Pod is explicitly mounted by the trusted worker.
    assert.equal(worker.spec.replicas, 1);
    assert.deepEqual(worker.spec.strategy, { type: "Recreate" });
    assert.equal(workerPod.automountServiceAccountToken, false);
    assert.equal(workerPod.terminationGracePeriodSeconds, 75);
    assert.equal(workerPod.securityContext.runAsUser, 1000);
    assert.equal(workerPod.securityContext.runAsGroup, 1000);
    assert.equal(workerPod.securityContext.fsGroup, 1000);
    // Native sidecar termination follows broker termination, keeping receipt writes available.
    assert.equal(controller.restartPolicy, "Always");
    assert.deepEqual(
      workerPod.initContainers.map(({ name }) => name),
      ["worker"],
    );
    const apiAccess = workerPod.volumes.find(({ name }) => name === "worker-api-access");
    assert.equal(apiAccess.projected.defaultMode, 0o440);
    assert.deepEqual(apiAccess.projected.sources, [
      { serviceAccountToken: { path: "token", expirationSeconds: 3600 } },
      { configMap: { name: "kube-root-ca.crt", items: [{ key: "ca.crt", path: "ca.crt" }] } },
      {
        downwardAPI: {
          items: [
            { path: "namespace", fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" } },
          ],
        },
      },
    ]);
    assert.deepEqual(
      controller.volumeMounts.find(({ name }) => name === "worker-api-access"),
      {
        name: "worker-api-access",
        mountPath: "/var/run/secrets/kubernetes.io/serviceaccount",
        readOnly: true,
      },
    );

    // All consumers share the operator's one registry; public trust is separate from private TLS.
    for (const deployment of [api, worker]) {
      const pod = deployment.spec.template.spec;
      assert.deepEqual(pod.volumes.find(({ name }) => name === "repository-registry").configMap, {
        name: "repository-registry-v1",
        items: [{ key: "registry.json", path: "registry.json" }],
      });
      assert.deepEqual(pod.volumes.find(({ name }) => name === "repository-public-ca").secret, {
        secretName: "repository-public-ca",
        items: [{ key: "ca.crt", path: "ca.crt" }],
      });
      for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
        assert.deepEqual(
          container.volumeMounts.find(({ name }) => name === "repository-registry"),
          {
            name: "repository-registry",
            mountPath: "/etc/openclaw/repository-registry",
            readOnly: true,
          },
        );
      }
      const main = deployment === worker ? controller : pod.containers[0];
      assert.deepEqual(
        main.volumeMounts.find(({ name }) => name === "repository-public-ca"),
        {
          name: "repository-public-ca",
          mountPath: "/etc/openclaw/repository-ca",
          readOnly: true,
        },
      );
      assert.ok(!mounts(main).includes("repository-inputs"));
      assert.ok(!mounts(main).includes("repository-private"));
    }
    assert.ok(!mounts(api.spec.template.spec.containers[0]).includes("repository-control"));
    assert.ok(mounts(controller).includes("repository-control"));
    assert.deepEqual(mounts(service).sort(), [
      "repository-control",
      "repository-inputs",
      "repository-private",
      "repository-registry",
    ]);
    assert.equal(service.env, undefined);
    assert.equal(service.securityContext.allowPrivilegeEscalation, false);
    assert.equal(service.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(service.securityContext.capabilities.drop, ["ALL"]);
    const inputs = workerPod.volumes.find(({ name }) => name === "repository-inputs").projected;
    assert.equal(inputs.defaultMode, 0o440);
    assert.deepEqual(inputs.sources, [
      {
        secret: { name: "repository-config", items: [{ key: "config.json", path: "config.json" }] },
      },
      {
        secret: {
          name: "repository-tls",
          items: [
            { key: "tls.crt", path: "tls.crt" },
            { key: "tls.key", path: "tls.key" },
          ],
        },
      },
    ]);
    for (const name of ["repository-private", "repository-control"]) {
      const volume = workerPod.volumes.find((volume) => volume.name === name);
      assert.equal(volume.emptyDir.medium, "Memory");
      assert.ok(volume.emptyDir.sizeLimit);
    }
    assert.deepEqual(service.command, [
      "node",
      "/app/dist/composition/repository-credentials/projected-inputs.js",
    ]);
    assert.deepEqual(service.args, [
      "--public-origin",
      "https://git.openclaw-system.svc.cluster.local",
      "--backend-id",
      "github-primary",
      "--authority",
      "prepared-git",
    ]);
    assert.deepEqual(service.readinessProbe.exec.command, [
      "node",
      "/app/dist/composition/repository-credentials/probe.js",
    ]);

    // Service and CNI policy use different ports: authorization traffic reaches endpoint TCP 8443.
    const endpoint = named("Service", "git");
    assert.equal(endpoint.spec.type, "ClusterIP");
    assert.deepEqual(endpoint.spec.selector, worker.spec.selector.matchLabels);
    assert.deepEqual(endpoint.spec.ports, [
      { name: "https", port: 443, targetPort: 8443, protocol: "TCP" },
    ]);
    const ingress = named("NetworkPolicy", "openclaw-enterprise-prepared-repository-ingress");
    assert.deepEqual(ingress.spec.podSelector.matchLabels, endpoint.spec.selector);
    const tenantWorker = named("ClusterRole", "oce-openclaw-tenant-worker");
    assert.deepEqual(
      tenantWorker.rules.filter(({ resources }) => resources.includes("secrets")),
      [
        {
          apiGroups: [""],
          resources: ["secrets"],
          verbs: ["get", "list", "create", "update", "patch", "delete"],
        },
      ],
    );
    // Tenant role binding remains an operator action; no Agent identity receives Secret access here.
    assert.ok(
      !objects.some(
        ({ kind, roleRef }) =>
          ["RoleBinding", "ClusterRoleBinding"].includes(kind) &&
          roleRef.name === tenantWorker.metadata.name,
      ),
    );
  },
);

test(
  "TokenService Git mounts the finite registry without legacy Git components",
  tooling,
  async () => {
    const objects = await resources(
      (
        await render({
          "repositoryCredentials.registryConfigMapName": "repository-registry-v1",
          "repositoryCredentials.registryKey": "repositories.json",
        })
      ).stdout,
    );
    const api = findResource(objects, "Deployment", "openclaw-enterprise-api");
    const worker = findResource(objects, "Deployment", "openclaw-enterprise-worker");
    const initialization = findResource(objects, "Job", "oce-initialization");
    for (const [workload, containerName] of [
      [api, "api"],
      [worker, "worker"],
      [initialization, "installation-check"],
    ]) {
      assert.ok(workload);
      const pod = workload.spec.template.spec;
      assert.deepEqual(pod.volumes.find(({ name }) => name === "repository-registry")?.configMap, {
        name: "repository-registry-v1",
        items: [{ key: "repositories.json", path: "registry.json" }],
      });
      const container = [...(pod.initContainers ?? []), ...pod.containers].find(
        ({ name }) => name === containerName,
      );
      assert.deepEqual(
        container?.volumeMounts.find(({ name }) => name === "repository-registry"),
        {
          name: "repository-registry",
          mountPath: "/etc/openclaw/repository-registry",
          readOnly: true,
        },
      );
      assert.equal(
        pod.volumes.some(({ name }) =>
          /prepared-repository|repository-control|worker-api-access/.test(name),
        ),
        false,
      );
      assert.equal(
        pod.containers.some(({ name }) => name === "repository-credentials"),
        false,
      );
    }
    assert.equal(
      objects.some(({ kind, metadata }) => kind === "Service" && metadata.name === "git"),
      false,
    );
    await assert.rejects(
      render({ "repositoryCredentials.registryConfigMapName": "INVALID" }),
      /repositoryCredentials.registryConfigMapName/,
    );
    await assert.rejects(
      render({
        "repositoryCredentials.registryConfigMapName": "repository-registry-v1",
        "database.caSecretName": "database-ca",
        "database.caMountPath": "/etc/openclaw/repository-registry",
      }),
      /database.caMountPath.*distinct/,
    );
  },
);

test(
  "prepared Git broker Helm selection omits App credentials and preserves TLS/control",
  tooling,
  async () => {
    const { stdout } = await render({
      ...repositoryCredentialValues,
      "repositoryCredentials.authority": "prepared-git",
      "repositoryCredentials.clusterDomain": "cluster.internal",
      "repositoryCredentials.preparedCustodySecretName": "test-git-custody",
      "repositoryCredentials.preparedProviderCaConfigMapName": "test-git-provider-ca",
    });
    const objects = await resources(stdout);
    assert.equal(
      objects.some(
        ({ kind, metadata }) =>
          kind === "NetworkPolicy" &&
          metadata.name === "openclaw-enterprise-repository-credentials-ingress",
      ),
      false,
      "ordinary repository ingress would add its broad peer grant to the prepared broker",
    );
    const preparedIngress = findResource(
      objects,
      "NetworkPolicy",
      "openclaw-enterprise-prepared-repository-ingress",
    );
    assert.deepEqual(preparedIngress.spec.ingress, []);
    const pod = findResource(objects, "Deployment", "openclaw-enterprise-worker").spec.template
      .spec;
    const broker = pod.containers.find(({ name }) => name === "repository-credentials");
    assert.deepEqual(broker.args.slice(-2), ["--authority", "prepared-git"]);
    const service = findResource(objects, "Service", "git");
    const hostname = "git.openclaw-system.svc.cluster.internal";
    assert.equal(
      service.metadata.annotations["openclaw.dev/repository-credentials-hostname"],
      hostname,
    );
    assert.equal(broker.args[broker.args.indexOf("--public-origin") + 1], `https://${hostname}`);
    assert.deepEqual(service.spec.ports, [
      { name: "https", port: 443, targetPort: 8443, protocol: "TCP" },
    ]);
    const owner = "prepared-repository-owner";
    assert.deepEqual(
      [...pod.containers, ...(pod.initContainers ?? [])]
        .filter(({ volumeMounts }) => volumeMounts?.some(({ name }) => name === owner))
        .map(({ name }) => name),
      ["worker"],
    );
    assert.deepEqual(
      pod.volumes
        .find(({ name }) => name === owner)
        .projected.sources.map(({ secret }) => secret.name),
      [repositoryCredentialValues["repositoryCredentials.appKeySecretName"], "test-git-custody"],
    );
    assert.ok(broker.volumeMounts.some(({ name }) => name === "prepared-repository-ca"));
    const inputs = pod.volumes.find(({ name }) => name === "repository-inputs");
    assert.deepEqual(
      inputs.projected.sources.map(({ secret }) => secret.name),
      ["repository-config", "repository-tls"],
    );
    assert.ok(broker.volumeMounts.some(({ name }) => name === "repository-control"));
    assert.ok(broker.volumeMounts.some(({ name }) => name === "repository-registry"));
    assert.equal(
      broker.volumeMounts.some(({ name }) => /issuer|app-key|custody/.test(name)),
      false,
    );
    await assert.rejects(
      render({ ...repositoryCredentialValues, "repositoryCredentials.authority": "unknown" }),
      /signing gateway retired/,
    );
  },
);

test(
  "repository credential Helm packaging derives the broker origin from Service settings",
  tooling,
  async () => {
    for (const [namespace, serviceName, clusterDomain, expectedOrigin, hostname] of [
      ["tenant-control", undefined, undefined, "https://git.tenant-control.svc.cluster.local"],
      ["tenant-control", "git", undefined, "https://git.tenant-control.svc.cluster.local"],
      [
        "tenant-control",
        "git",
        undefined,
        "https://git.tenant-control.svc",
        "git.tenant-control.svc",
      ],
      [
        "tenant-control",
        "git",
        "cluster.internal",
        "https://git.tenant-control.svc.cluster.internal",
        "git.tenant-control.svc.cluster.internal",
      ],
      [
        "tenant-control",
        "git",
        "cluster.internal",
        "https://git.tenant-control.svc.cluster.internal",
      ],
      [
        "openclaw-system",
        "openclaw-enterprise-repository-credentials",
        undefined,
        "https://openclaw-enterprise-repository-credentials.openclaw-system.svc.cluster.local",
      ],
    ]) {
      const overrides = {
        ...repositoryCredentialValues,
        ...(hostname === undefined ? {} : { "repositoryCredentials.hostname": hostname }),
        ...(serviceName === undefined ? {} : { "repositoryCredentials.serviceName": serviceName }),
        ...(clusterDomain === undefined
          ? {}
          : { "repositoryCredentials.clusterDomain": clusterDomain }),
      };
      const objects = await renderObjects(overrides, {
        namespace,
        isUpgrade: serviceName !== undefined,
      });
      const endpointName = serviceName ?? "git";
      assert.ok(
        objects.some(
          (object) => object.kind === "Service" && object.metadata.name === endpointName,
        ),
      );
      const worker = findResource(objects, "Deployment", "openclaw-enterprise-worker");
      const broker = worker.spec.template.spec.containers.find(
        ({ name }) => name === "repository-credentials",
      );
      assert.deepEqual(broker.args, [
        "--public-origin",
        expectedOrigin,
        "--backend-id",
        "github-primary",
        "--authority",
        "prepared-git",
      ]);
    }
  },
);

test(
  "repository credential origin helper reports the rendered broker endpoint",
  tooling,
  async (t) => {
    const directory = await temporaryDirectory(t, "broker-origin-helper-");
    const valuesFile = join(directory, "values.json");
    await writeFile(
      valuesFile,
      JSON.stringify({
        images: { controller: values["images.controller"] },
        gatewayRouting: { enabled: false },
        channelEgress: { enabled: false },
        agentNativeAdmin: { domain: values["agentNativeAdmin.domain"] },
        auth: {
          baseUrl: values["auth.baseUrl"],
          secretName: values["auth.secretName"],
          secretKey: values["auth.secretKey"],
        },
        bootstrap: {
          adminEmail: values["bootstrap.adminEmail"],
          credentials: { secretName: values["bootstrap.credentials.secretName"] },
        },
        api: {
          clients: [
            {
              namespace: values["api.clients[0].namespace"],
              podLabels: { app: values["api.clients[0].podLabels.app"] },
            },
          ],
        },
        database: { cidrs: [values["database.cidrs[0]"]] },
        cluster: { cidrs: [values["cluster.cidrs[0]"]] },
        repositoryCredentials: {
          enabled: true,
          authority: "prepared-git",
          preparedCustodySecretName: "repository-custody",
          image: repositoryCredentialValues["repositoryCredentials.image"],
          serviceName: "broker",
          hostname: "broker.openclaw-system.svc",
          backendId: "github-$$(BACKEND)",
          registryConfigMapName: "repository-registry-v1",
          serviceConfigSecretName: "repository-config",
          appKeySecretName: "repository-app-key",
          tlsSecretName: "repository-tls",
          publicCaSecretName: "repository-public-ca",
        },
      }),
      { mode: 0o600 },
    );
    const rendered = JSON.parse(
      (
        await execute(
          "node",
          [
            "scripts/render-repository-credentials-origin.ts",
            "--release",
            "oce",
            "--namespace",
            "openclaw-system",
            "--values",
            valuesFile,
          ],
          { cwd: repository, maxBuffer: 2_000_000 },
        )
      ).stdout,
    );
    assert.deepEqual(rendered, {
      origin: "https://broker.openclaw-system.svc",
      hostname: "broker.openclaw-system.svc",
      serviceName: "broker",
      namespace: "openclaw-system",
      release: "oce",
      backendId: "github-$$(BACKEND)",
    });
  },
);

test(
  "image upgrade helper preserves the live broker endpoint before rendering Helm",
  tooling,
  async (t) => {
    const directory = await temporaryDirectory(t, "broker-upgrade-");
    const bin = join(directory, "bin");
    await mkdir(bin);
    const liveValues = join(directory, "live-values.yaml");
    // Use real Helm/yq; remote reads and image qualification are fixtures.
    const defaults = await readFile(
      new URL("../../deploy/helm/openclaw-enterprise/values.yaml", import.meta.url),
      "utf8",
    );
    await writeFile(liveValues, defaults, { mode: 0o600 });
    const initial = { ...values, ...repositoryCredentialValues };
    const editLiveValues = (expression) =>
      execute(process.env.OCC_YQ_BIN ?? "yq", ["-i", expression, liveValues]);
    for (const [key, value] of Object.entries(initial)) {
      await editLiveValues(`${key.startsWith(".") ? key : `.${key}`} = ${JSON.stringify(value)}`);
    }
    await editLiveValues(
      ".gatewayRouting.enabled = false | .channelEgress.enabled = false | .repositoryCredentials.enabled = true | del(.repositoryCredentials.hostname, .repositoryCredentials.serviceName)",
    );
    const installation = join(directory, "installation.json");
    const kubeconfig = join(directory, "kubeconfig");
    const key = join(directory, "key");
    // The upgrade helper compares the protected Installation with its live Secret.
    const installationDocument = loadYaml(
      await readFile(
        new URL("../../deploy/examples/production/installation.yaml", import.meta.url),
        "utf8",
      ),
    );
    installationDocument.backend = [
      {
        id: "github-primary",
        type: "github",
        configuration: { registryPath: "/etc/openclaw/repository-registry/registry.json" },
        drivers: { repo: "repository-credentials" },
      },
    ];
    installationDocument.repository = {
      id: "repository-credentials",
      configuration: { sessionDurationSeconds: 86400 },
      nativeSender: {
        controlSocket: "/run/openclaw/repository-control/private/control.sock",
        publicCaPath: "/etc/openclaw/repository-ca/ca.crt",
      },
      preparedGitHub: {
        custodyKeyPath: "/etc/openclaw/prepared-repository/custody.key",
        privateKeyPath: "/etc/openclaw/prepared-repository/private-key.pem",
      },
    };
    installationDocument.drivers.compute.configuration.network.repositoryCredentials = {
      namespace: "openclaw-system",
      podLabels: {
        "app.kubernetes.io/name": "openclaw-enterprise",
        "app.kubernetes.io/instance": "oce",
        "app.kubernetes.io/component": "worker",
      },
      port: 8443,
    };
    await writeFile(installation, JSON.stringify(installationDocument), { mode: 0o600 });
    for (const path of [kubeconfig, key]) {
      await writeFile(path, "fixture", { mode: 0o600 });
    }
    const secret = join(directory, "secret.json");
    await writeFile(
      secret,
      JSON.stringify({
        metadata: {
          uid: "secret-uid",
          resourceVersion: "1",
          annotations: { "openclaw.dev/installation-id": "ins_test" },
        },
        data: {
          "installation.yaml": Buffer.from(JSON.stringify(installationDocument)).toString("base64"),
        },
      }),
      { mode: 0o600 },
    );
    const worker = join(directory, "worker.json");
    const nodes = join(directory, "nodes.json");
    const probeCalls = join(directory, "probe-calls.txt");
    const helmCalls = join(directory, "helm-calls.txt");
    const controllerImage = `registry.example.invalid/controller@sha256:${"c".repeat(64)}`;
    const brokerImage = `registry.example.invalid/repository-credentials@sha256:${"e".repeat(64)}`;
    await writeFile(
      nodes,
      JSON.stringify({
        items: [
          {
            metadata: {
              name: "fixture-node",
              uid: "fixture-node-uid",
              labels: { "kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64" },
            },
            status: { nodeInfo: { operatingSystem: "linux", architecture: "amd64" } },
          },
        ],
      }),
    );
    const wrappers = {
      kubectl: `case "$*" in
  *'get secret '*) cat "$TEST_SECRET" ;;
  *'get deployment openclaw-enterprise-worker '*) cat "$TEST_WORKER" ;;
  *'get nodes --output json'*) cat "$TEST_NODES" ;;
  *'get deployments,statefulsets,pods,persistentvolumeclaims '*) printf '{"items":[]}' ;;
  *'get --raw=/readyz'*) printf 'ok' ;;
  *) exit 90 ;;
esac
`,
      occ: `[[ $# == 4 && "$1" == --output && "$2" == json && "$3" == installation ]] || exit 94
case "$4" in
  get) printf '{"id":"ins_test"}' ;;
  deployment-inventory) printf '{"installationId":"ins_test","namespaces":[]}' ;;
  *) exit 94 ;;
esac
`,
      // This test proves chart endpoint preservation, not image compatibility.
      node: `if [[ "$1" == scripts/upgrade-repository-image-probe.ts ]]; then
  [[ $# == 4 ]] || exit 92
  printf '%s|%s|%s\\n' "$2" "$3" "$4" >> "$TEST_PROBE_CALLS"
  printf '{"fixture":true}\\n'
elif [[ "$1" == scripts/lib/image-reference-problem.ts && $# == 2 ]]; then
  exec "$TEST_REAL_NODE" "$@"
else
  exit 92
fi
`,
      docker: "exit 93",
      helm: `case "$1 $2" in
  'get values') cat "$TEST_LIVE_VALUES" ;;
  'status oce') if [[ "$*" == *'--output json'* ]]; then printf '{"name":"oce","namespace":"openclaw-system","version":1,"info":{"status":"deployed"}}'; else printf 'deployed'; fi ;;
  'template oce')
    # Only delegate the local chart render. No extra flags can select server-side rendering.
    [[ $# == 12 && "$3" == deploy/helm/openclaw-enterprise &&
       "$4" == --kubeconfig && "$5" == /* && "$6" == --kube-context && "$7" == fixture &&
       "$8" == --namespace && "$9" == openclaw-system &&
       "\${10}" == --is-upgrade && "\${11}" == --values && "\${12}" == /* ]] || exit 91
    exec "$TEST_REAL_HELM" "$@" ;;
  'upgrade --install')
    for arg in "$@"; do
      [[ "$arg" == --dry-run=server ]] && exit 47
    done
    exit 91 ;;
  *) exit 91 ;;
esac
`,
    };
    for (const [name, contents] of Object.entries(wrappers)) {
      await writeCommand(bin, name, contents, {
        interpreter: "bash",
        log: name === "helm" ? helmCalls : undefined,
      });
    }
    const realHelm = (await execute("sh", ["-c", 'command -v "$1"', "sh", helm])).stdout.trim();
    const { stdout: sourceRevision } = await execute("git", ["rev-parse", "HEAD"], {
      cwd: repository,
    });
    for (const [name, hostname, configuredHostname, failure] of [
      ["short", "broker.openclaw-system.svc"],
      ["full", "broker.openclaw-system.svc.cluster.local"],
      [
        "conflicting",
        "broker.openclaw-system.svc",
        "broker.openclaw-system.svc.cluster.local",
        /live origin and Helm Service settings disagree/,
      ],
      [
        "foreign",
        "broker.other-namespace.svc",
        undefined,
        /live origin and Helm Service settings disagree/,
      ],
    ]) {
      await writeFile(
        worker,
        JSON.stringify({
          metadata: { labels: { "app.kubernetes.io/instance": "oce" } },
          spec: {
            template: {
              spec: {
                containers: [
                  {
                    name: "repository-credentials",
                    args: [
                      "--public-origin",
                      `https://${hostname}`,
                      "--backend-id",
                      "github-primary",
                      "--authority",
                      "prepared-git",
                    ],
                  },
                ],
              },
            },
          },
        }),
      );
      await editLiveValues(
        configuredHostname
          ? `.repositoryCredentials.hostname = ${JSON.stringify(configuredHostname)}`
          : "del(.repositoryCredentials.hostname)",
      );
      const originalValues = await readFile(liveValues);
      const evidence = join(directory, name);
      await writeFile(probeCalls, "", { mode: 0o600 });
      await writeFile(helmCalls, "", { mode: 0o600 });
      await assert.rejects(
        execute(
          new URL("../../scripts/upgrade-production-images", import.meta.url).pathname,
          [
            "--kubeconfig",
            kubeconfig,
            "--context",
            "fixture",
            "--namespace",
            "openclaw-system",
            "--release",
            "oce",
            "--values",
            liveValues,
            "--installation",
            installation,
            "--controller-image",
            controllerImage,
            "--broker-image",
            brokerImage,
            "--source-revision",
            sourceRevision.trim(),
            "--evidence-dir",
            evidence,
            "--occ",
            join(bin, "occ"),
          ],
          {
            cwd: repository,
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              OCC_URL: "https://occ.example.invalid",
              OCC_SERVICE_KEY_FILE: key,
              TEST_SECRET: secret,
              TEST_WORKER: worker,
              TEST_NODES: nodes,
              // This raw broker probe uses a get-only kubectl stand-in, not a credential plugin.
              KUBERC: "off",
              TEST_PROBE_CALLS: probeCalls,
              TEST_REAL_NODE: process.execPath,
              TEST_LIVE_VALUES: liveValues,
              TEST_REAL_HELM: realHelm,
            },
          },
        ),
        (error) => {
          if (failure) {
            assert.match(error.stderr, failure);
          } else {
            assert.equal(error.code, 47, error.stderr);
          }
          return true;
        },
      );
      assert.ok((await readFile(liveValues)).equals(originalValues), "protected values changed");
      assert.equal(
        await readFile(probeCalls, "utf8"),
        `${controllerImage}|${brokerImage}|linux/amd64\n`,
      );
      const helmOperations = (await commandCalls(helmCalls)).map((call) => call.split(" ", 1)[0]);
      assert.deepEqual(
        helmOperations.filter((operation) => operation === "template" || operation === "upgrade"),
        failure ? [] : ["template", "upgrade"],
        name,
      );
      if (!failure) {
        // A failed dry-run has a render but no successful-preparation pointer.
        await assert.rejects(lstat(join(evidence, "prepared-helm-attempt.json")), {
          code: "ENOENT",
        });
        const attempts = await readdir(join(evidence, "helm-attempts"));
        assert.equal(attempts.length, 1);
        const candidate = await resources(
          await readFile(join(evidence, "helm-attempts", attempts[0], "rendered.yaml"), "utf8"),
        );
        const deployment = findResource(candidate, "Deployment", "openclaw-enterprise-worker");
        const broker = deployment.spec.template.spec.containers.find(
          ({ name }) => name === "repository-credentials",
        );
        assert.equal(broker.args[1], `https://${hostname}`);
        assert.ok(
          candidate.some(({ kind, metadata }) => kind === "Service" && metadata.name === "broker"),
        );
      }
    }
  },
);

test(
  "repository credential ingress stays closed until Compute admits a prepared Harness revision",
  tooling,
  async () => {
    const objects = await renderObjects(repositoryCredentialValues);
    const worker = findResource(objects, "Deployment", "openclaw-enterprise-worker");
    const destination = {
      namespace: "openclaw-system",
      labels: worker.spec.template.metadata.labels,
    };
    const source = {
      namespace: "oce-tenant",
      namespaceLabels: {
        "kubernetes.io/metadata.name": "oce-tenant",
        "openclaw.dev/namespace": "tenant",
      },
      labels: {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/workload-role": "agent",
        "openclaw.dev/namespace": "tenant",
        "openclaw.dev/agent": "agent-one",
        "openclaw.dev/revision": "revision-one",
        "openclaw.dev/service-principal": "principal-one",
        "openclaw.dev/network-profile": "broad-egress-v1",
      },
    };
    const allowed = (peer = source, port = 8443, protocol = "TCP", chart = objects) =>
      chartAllowsIngress(chart, destination, peer, port, protocol);

    // Helm has no admitted revisions. Check all additive policies, since a broad
    // grant elsewhere would bypass Compute's later admission of exact Harness peers.
    assert.equal(allowed(), false, "dedicated revision has not been admitted by Compute");
    const embedded = {
      ...source,
      labels: { ...source.labels, "openclaw.dev/workload-role": "gateway" },
    };
    delete embedded.labels["openclaw.dev/revision"];
    assert.equal(allowed(embedded), false, "embedded gateways cannot use prepared native Git");

    // Tenant ownership and workload labels alone must never grant broker access.
    for (const peer of [source, embedded]) {
      assert.equal(allowed({ ...peer, namespaceLabels: {} }), false, "unmanaged namespace");
      for (const key of ["app.kubernetes.io/managed-by", "openclaw.dev/agent"]) {
        const labels = { ...peer.labels };
        delete labels[key];
        assert.equal(allowed({ ...peer, labels }), false, `missing ${key}`);
      }
      assert.equal(
        allowed({ ...peer, labels: { ...peer.labels, "app.kubernetes.io/managed-by": "other" } }),
        false,
        "foreign workload manager",
      );
      assert.equal(allowed(peer, 443), false, "Service port is not the endpoint port");
      assert.equal(allowed(peer, 8444), false, "unrelated endpoint port");
      assert.equal(allowed(peer, 8443, "UDP"), false, "TCP only");
    }
    const noRevision = { ...source.labels };
    delete noRevision["openclaw.dev/revision"];
    assert.equal(allowed({ ...source, labels: noRevision }), false, "dedicated revision required");
    for (const role of [undefined, "worker", "api", "other"]) {
      const labels = { ...source.labels, "openclaw.dev/workload-role": role };
      assert.equal(allowed({ ...source, labels }), false, `unintended workload role ${role}`);
    }
    const disabled = await renderObjects();
    assert.equal(
      allowed(source, 8443, "TCP", disabled),
      false,
      "disabled service grants no ingress",
    );
  },
);

test(
  "repository credential Helm packaging rejects incomplete or shared private inputs",
  tooling,
  async () => {
    for (const [overrides, message] of [
      [{ "repositoryCredentials.image": "repository-credentials:latest" }, /immutable SHA-256/],
      [
        { "repositoryCredentials.image": `repository-credentials@sha256:${"B".repeat(64)}` },
        /immutable SHA-256/,
      ],
      [
        {
          "repositoryCredentials.image": `registry.example.invalid/foo\u00a0bar@sha256:${"c".repeat(64)}`,
        },
        /immutable SHA-256/,
      ],
      [{ "repositoryCredentials.backendId": "" }, /backendId is required/],
      [{ "repositoryCredentials.registryConfigMapName": "" }, /registryConfigMapName is required/],
      [
        { "repositoryCredentials.registryKey": "bad/key" },
        /registryKey must be a Kubernetes Secret key/,
      ],
      [
        { "repositoryCredentials.serviceConfigKey": "." },
        /serviceConfigKey must be a Kubernetes Secret key/,
      ],
      [
        { "repositoryCredentials.appKeyKey": "bad/key" },
        /appKeyKey must be a Kubernetes Secret key/,
      ],
      [
        { "repositoryCredentials.publicCaKey": "..ca" },
        /publicCaKey must be a Kubernetes Secret key/,
      ],
      [{ "repositoryCredentials.publicCaSecretName": "repository-tls" }, /dedicated Secret/],
      [{ "repositoryCredentials.appKeySecretName": "occ-auth" }, /dedicated Secret/],
      [{ "repositoryCredentials.tlsSecretName": "repository-config" }, /dedicated Secret/],
      ...[
        "external.example.com",
        "git.other-namespace.svc",
        "other.openclaw-system.svc",
        "git.openclaw-system.svc.other-cluster",
        "https://git.openclaw-system.svc",
        "git.openclaw-system.svc:443",
        "git.openclaw-system.svc.",
      ].map((hostname) => [{ "repositoryCredentials.hostname": hostname }, /hostname must match/]),
      [{ "repositoryCredentials.hostname[0]": "git" }, /hostname must be a string/],
      [{ "repositoryCredentials.serviceName": "1git" }, /DNS-1035/],
      [{ "repositoryCredentials.serviceName": "git.openclaw-system.svc" }, /DNS-1035/],
      [{ "repositoryCredentials.serviceName": "a".repeat(64) }, /DNS-1035/],
      [{ "repositoryCredentials.clusterDomain": "cluster.local." }, /cluster DNS domain/],
      [{ "repositoryCredentials.clusterDomain": "Cluster.local" }, /cluster DNS domain/],
      [{ "repositoryCredentials.clusterDomain": `${"a".repeat(64)}.local` }, /cluster DNS domain/],
      [{ "repositoryCredentials.clusterDomain": "a".repeat(254) }, /cluster DNS domain/],
      [{ "repositoryCredentials.clusterDomain[0]": "cluster" }, /cluster DNS domain/],
      [
        {
          "repositoryCredentials.clusterDomain": `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(38)}`,
        },
        /broker hostname/,
      ],
    ]) {
      await assert.rejects(render({ ...repositoryCredentialValues, ...overrides }), message);
    }
    await assert.rejects(
      render(repositoryCredentialValues, { isUpgrade: true }),
      /repositoryCredentials.serviceName must be explicit during upgrades/,
    );
  },
);

test("the chart validates scalar and literal repository backend IDs", tooling, async () => {
  const message =
    /repositoryCredentials\.backendId must follow the Backend ID rule: 1 to 200 characters, with no leading or trailing whitespace and no control characters or line or paragraph separators/;
  for (const backendId of [
    " github-primary",
    "github-primary ",
    "github-primary\nmore",
    "a".repeat(201),
    "\uFEFFgithub-primary",
    "github-primary\uFEFF",
  ]) {
    await assert.rejects(
      render(repositoryCredentialValues, {
        strings: { "repositoryCredentials.backendId": backendId },
      }),
      message,
      JSON.stringify(backendId),
    );
  }
  await assert.rejects(
    render(repositoryCredentialValues, {
      strings: { "repositoryCredentials.backendId": "😀".repeat(101) },
    }),
    /repositoryCredentials\.backendId must fit in 200 UTF-16 code units for a GitHub Backend, because repository bindings store it under that bound/,
    "101 emoji",
  );
  for (const [backendId, argument] of [
    [123, "123"],
    [true, "true"],
    ["123", "123"],
    ["true", "true"],
    ["github-primary", "github-primary"],
    ["😀".repeat(100), "😀".repeat(100)],
    ["github-$", "github-$$"],
    ["github-$$", "github-$$$$"],
    ["github-$(BACKEND)", "github-$$(BACKEND)"],
    ["github-$$(BACKEND)", "github-$$$$(BACKEND)"],
  ]) {
    // Scalars use normal --set typing; strings retain the explicit string override.
    const objects = await renderObjects(
      { ...repositoryCredentialValues, "repositoryCredentials.backendId": backendId },
      typeof backendId === "string"
        ? { strings: { "repositoryCredentials.backendId": backendId } }
        : {},
    );
    const broker = deploymentPodSpec(objects, "worker").containers.find(
      ({ name }) => name === "repository-credentials",
    );
    assert.equal(
      broker.args[broker.args.indexOf("--backend-id") + 1],
      argument,
      JSON.stringify(backendId),
    );
  }
});

test("the chart refuses installation names the bootstrap Job refuses", tooling, async () => {
  await checkInstallationNameValues();
});

test(
  "the chart runs the migration selected by each controller image in the same process",
  tooling,
  async (t) => {
    await checkImageSelectedMigration(t);
  },
);

test(
  "the staged sign-in chart preserves the historical worker probes for both Helm operations",
  tooling,
  async (t) => {
    await checkStagedWorkerProbes(t);
  },
);

test(
  "the production image executes the chart worker probes as the worker user",
  {
    skip: tooling.skip || !process.env.OCC_TEST_PRODUCTION_IMAGE,
  },
  async (t) => {
    await checkProductionImageWorkerProbes(t);
  },
);

test(
  "the production Helm chart supports explicit routing opt-out with ordered bootstrap",
  tooling,
  async () => {
    const { stdout } = await render(controlPlaneSelectorValues);
    const objects = await resources(stdout);
    // The chart exposes exactly one internal controller Service and no public ingress surface.
    const services = objects.filter(({ kind }) => kind === "Service");
    assert.equal(services.length, 1);
    assert.equal(services[0].spec.type, "ClusterIP");
    assert.ok(!objects.some(({ metadata }) => metadata.name.includes("repository-credentials")));
    for (const deployment of objects.filter(({ kind }) => kind === "Deployment")) {
      const { containers, volumes } = deployment.spec.template.spec;
      assert.equal(containers.length, 1);
      assert.ok(!volumes.some(({ name }) => name.startsWith("repository-")));
      assert.ok(!containers[0].env.some(({ name }) => name === "OCC_GATEWAY_API_KEY_PATH"));
    }
    const tenantWorker = findResource(objects, "ClusterRole", "oce-openclaw-tenant-worker");
    assert.deepEqual(
      tenantWorker.rules.filter(({ resources }) => resources.includes("secrets")),
      [
        {
          apiGroups: [""],
          resources: ["secrets"],
          verbs: ["get", "create", "update", "patch", "delete"],
        },
      ],
    );
    const gatewayObserver = findResource(objects, "ClusterRole", "oce-openclaw-gateway-observer");
    assert.deepEqual(gatewayObserver.rules, [
      { apiGroups: ["apps"], resources: ["deployments"], verbs: ["list"] },
      { apiGroups: [""], resources: ["pods"], verbs: ["get", "list"] },
      { apiGroups: [""], resources: ["pods/proxy"], verbs: ["get"] },
      ...runtimeLogRules,
    ]);
    assert.equal(
      objects.some(
        ({ kind, roleRef }) =>
          ["RoleBinding", "ClusterRoleBinding"].includes(kind) &&
          roleRef?.name === gatewayObserver.metadata.name,
      ),
      false,
    );

    assert.ok(
      !objects.some(({ kind }) =>
        ["Ingress", "Gateway", "EnvoyProxy", "SecurityPolicy", "Certificate", "Issuer"].includes(
          kind,
        ),
      ),
    );

    // Initialization, API, and worker use distinct identities; database credentials remain isolated.
    for (const component of ["initialization", "api", "worker"]) {
      assert.ok(findResourceByComponent(objects, "ServiceAccount", component));
    }
    const initialization = findResourceByComponent(objects, "Job", "initialization");
    assert.equal(initialization.spec.backoffLimit, 0);
    const pod = initialization.spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.nodeSelector, { "oce-role": "control" });
    assert.equal(pod.securityContext.fsGroupChangePolicy, "OnRootMismatch");
    const [check, migration] = pod.initContainers;
    const [bootstrap] = pod.containers;
    assert.equal(check.name, "installation-check");
    assert.equal(migration.name, "migration");
    assert.deepEqual(migration.args, [...selectedImageMigrationEntry, "--expect-empty"]);
    assert.equal(bootstrap.name, "bootstrap");
    assert.deepEqual(bootstrap.args, ["scripts/bootstrap-installation.mjs", "--require-fresh"]);
    assert.ok(migration.env.some(({ name }) => name === "OCC_MIGRATION_DATABASE_URL"));
    assert.ok(!migration.env.some(({ name }) => name === "OCC_DATABASE_URL"));
    assert.ok(bootstrap.env.some(({ name }) => name === "OCC_DATABASE_URL"));
    assert.ok(!bootstrap.env.some(({ name }) => name === "OCC_MIGRATION_DATABASE_URL"));

    function assertEnvValue(container, name, value) {
      assert.ok(
        container.env.some((entry) => entry.name === name && entry.value === value),
        `${container.name} must set ${name} to ${value}`,
      );
    }

    function assertAuthEnvironment(container) {
      assert.ok(
        container.env.some(
          ({ name, valueFrom }) =>
            name === "OCC_AUTH_SECRET" &&
            valueFrom?.secretKeyRef?.name === "occ-auth" &&
            valueFrom.secretKeyRef.key === "secret",
        ),
        `${container.name} must read OCC_AUTH_SECRET from occ-auth/secret`,
      );
      assertEnvValue(container, "OCC_AUTH_BASE_URL", "https://occ.example.invalid");
    }

    assertAuthEnvironment(bootstrap);
    for (const [name, value] of Object.entries({
      OCC_BOOTSTRAP_ADMIN_EMAIL: "admin@example.invalid",
      OCC_BOOTSTRAP_INSTALLATION_NAME: "openclaw-enterprise",
      OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE: "/run/openclaw-bootstrap/admin-password",
      OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE: "/run/openclaw-bootstrap/admin-service-key",
    })) {
      assertEnvValue(bootstrap, name, value);
    }
    assert.deepEqual(
      pod.volumes.find(({ name }) => name === "bootstrap-credentials"),
      {
        name: "bootstrap-credentials",
        secret: {
          secretName: "occ-bootstrap-credentials",
          items: [
            { key: "admin-password", path: "admin-password" },
            { key: "admin-service-key", path: "admin-service-key" },
          ],
        },
      },
    );
    assert.deepEqual(
      bootstrap.volumeMounts.find(({ name }) => name === "bootstrap-credentials"),
      {
        name: "bootstrap-credentials",
        mountPath: "/run/openclaw-bootstrap",
        readOnly: true,
      },
    );
    assert.ok(!pod.volumes.some(({ persistentVolumeClaim }) => persistentVolumeClaim));
    for (const container of pod.initContainers) {
      assert.ok(!container.volumeMounts?.some(({ name }) => name === "bootstrap-credentials"));
    }
    for (const component of ["api", "worker"]) {
      const servicePod = deploymentPodSpec(objects, component);
      assert.ok(!servicePod.volumes?.some(({ name }) => name === "bootstrap-credentials"));
      for (const container of servicePod.containers) {
        assert.ok(!container.env?.some(({ name }) => name.startsWith("OCC_BOOTSTRAP_")));
      }
    }

    // The privileged initialization Pod is isolated before its pre-install hook starts.
    const bootstrapPolicies = objects.filter(
      ({ kind, metadata }) =>
        kind === "NetworkPolicy" && metadata.name.startsWith("oce-bootstrap-"),
    );
    assert.equal(bootstrapPolicies.length, 1);
    const isolation = bootstrapPolicies[0];
    assert.ok(
      Number(isolation.metadata.annotations["helm.sh/hook-weight"]) <
        Number(initialization.metadata.annotations["helm.sh/hook-weight"]),
    );
    assert.equal(
      isolation.spec.podSelector.matchLabels["app.kubernetes.io/component"],
      "initialization",
    );
    assert.deepEqual(isolation.spec.policyTypes, ["Ingress", "Egress"]);
    assert.equal(isolation.spec.ingress, undefined);
    assert.equal(isolation.spec.egress.length, 2);

    // Worker runtime authority includes scoped Secret delivery and remains unbound until operators authorize each tenant.
    const roles = objects.filter(({ kind }) => kind === "ClusterRole");
    const bindings = new Set(
      objects
        .filter(({ kind }) => kind === "ClusterRoleBinding")
        .map(({ roleRef }) => roleRef.name),
    );
    const tenant = roles.find(({ metadata }) => metadata.name.endsWith("-openclaw-tenant-worker"));
    const tenantApiRole = roles.find(({ metadata }) =>
      metadata.name.endsWith("-openclaw-tenant-api"),
    );
    const preflightRoles = roles.filter(({ metadata }) =>
      ["-openclaw-namespace-observer", "-openclaw-namespace-worker"].some((suffix) =>
        metadata.name.endsWith(suffix),
      ),
    );
    assert.ok(tenant);
    assert.ok(tenantApiRole);
    assert.equal(preflightRoles.length, 2);
    for (const role of preflightRoles) {
      assert.deepEqual(
        role.rules.filter(({ nonResourceURLs }) => nonResourceURLs !== undefined),
        [{ nonResourceURLs: ["/version"], verbs: ["get"] }],
      );
    }
    assert.ok(!bindings.has(tenant.metadata.name));
    assert.ok(!bindings.has(tenantApiRole.metadata.name));
    assert.ok(tenant.rules.some(({ resources }) => resources.includes("configmaps")));
    assert.deepEqual(tenantApiRole.rules, tenantApiRules());
    // Only the unbound tenant-worker role can list owned gateway claims and reconcile claims.
    assert.deepEqual(
      tenant.rules.filter(({ resources }) => resources.includes("persistentvolumeclaims")),
      [
        {
          apiGroups: [""],
          resources: ["persistentvolumeclaims"],
          verbs: ["get", "list", "create", "patch", "delete"],
        },
      ],
    );
    for (const role of roles.filter(({ metadata }) => metadata.name !== tenant.metadata.name)) {
      assert.ok(
        !role.rules.some(({ resources }) => resources?.includes("persistentvolumeclaims") === true),
      );
    }
    for (const role of roles.filter(
      ({ metadata }) =>
        metadata.name !== tenantApiRole.metadata.name &&
        !metadata.name.endsWith("-openclaw-tenant-worker"),
    )) {
      for (const rule of role.rules) {
        assert.ok(rule.resources?.includes("secrets") !== true);
        assert.ok(rule.resources?.includes("rolebindings") !== true);
        assert.ok(!rule.verbs.includes("*"));
      }
    }

    // Real rendered workloads retain restricted execution and mount credentials only by Secret reference.
    for (const component of ["api", "worker"]) {
      const pod = findResourceByComponent(objects, "Deployment", component).spec.template.spec;
      const container = pod.containers[0];
      assert.deepEqual(pod.nodeSelector, { "oce-role": "control" });
      assert.equal(pod.securityContext.runAsNonRoot, true);
      assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
      assert.equal(container.securityContext.allowPrivilegeEscalation, false);
      assert.equal(container.securityContext.readOnlyRootFilesystem, true);
      assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
      assert.ok(
        container.env.some(
          ({ name, valueFrom }) => name === "OCC_DATABASE_URL" && valueFrom?.secretKeyRef,
        ),
      );
      if (component === "api") {
        assertAuthEnvironment(container);
        assert.ok(!pod.volumes.some(({ name }) => name === "internal-admission"));
        assert.ok(!container.volumeMounts.some(({ name }) => name === "internal-admission"));
        assert.deepEqual(container.livenessProbe.httpGet, { path: "/healthz", port: "http" });
        assert.deepEqual(container.readinessProbe.httpGet, { path: "/readyz", port: "http" });
        // A slow boot must not trip liveness: the startup probe holds liveness off for 2 min.
        // Readiness waits for the first startup success, so a 1 s period lets the API take
        // traffic about when it listens instead of at a later probe tick.
        assert.deepEqual(container.startupProbe, {
          httpGet: { path: "/healthz", port: "http" },
          periodSeconds: 1,
          failureThreshold: 120,
        });
      } else {
        const readinessMount = container.volumeMounts.find(
          ({ name }) => name === "worker-readiness",
        );
        assert.equal(readinessMount.readOnly, undefined);
        assert.equal(
          container.env.find(({ name }) => name === "OCC_WORKER_READINESS_PATH").value,
          `${readinessMount.mountPath}/ready`,
        );
        // Liveness restarts a wedged run loop, so its progress marker must be writable too.
        assert.equal(
          container.env.find(({ name }) => name === "OCC_WORKER_LIVENESS_PATH").value,
          `${readinessMount.mountPath}/alive`,
        );
        assert.deepEqual(container.readinessProbe.exec.command, [
          "node",
          "scripts/production-healthcheck.ts",
          "worker",
          "ready",
        ]);
        assert.deepEqual(container.livenessProbe.exec.command, [
          "node",
          "scripts/production-healthcheck.ts",
          "worker",
        ]);
        // Each probe starts Node inside the worker's CPU limit: a 1 s timeout restarted
        // healthy workers on a busy node (finding 2789), and a slow boot gets the API's
        // 2 min before liveness starts.
        assert.equal(container.readinessProbe.timeoutSeconds, 5);
        assert.equal(container.livenessProbe.timeoutSeconds, 5);
        assert.deepEqual(container.startupProbe, {
          exec: container.livenessProbe.exec,
          timeoutSeconds: 5,
          periodSeconds: 5,
          failureThreshold: 24,
        });
      }
    }
    assert.ok(!stdout.includes("OCC_INTERNAL_API_"));
    assert.ok(!stdout.includes("internal-admission"));
    assert.ok(!stdout.includes("bearer-token"));
    assert.equal(objects.filter(({ kind }) => kind === "Secret").length, 0);
    assert.ok(
      objects.some(
        ({ kind, metadata }) => kind === "NetworkPolicy" && metadata.name.endsWith("default-deny"),
      ),
    );
    const dependencyEgress = findResource(
      objects,
      "NetworkPolicy",
      "openclaw-enterprise-dependency-egress",
    );
    // Shared grants belong only to control-plane workloads in this release.
    assert.deepEqual(dependencyEgress.spec.podSelector, {
      matchLabels: {
        "app.kubernetes.io/name": "openclaw-enterprise",
        "app.kubernetes.io/instance": "oce",
        "app.kubernetes.io/component": "initialization",
      },
    });
    assert.deepEqual(
      dependencyEgress.spec.egress.find(({ ports }) => ports.some(({ port }) => port === 5432)).to,
      [{ ipBlock: { cidr: "10.45.0.12/32" } }, { ipBlock: { cidr: "10.45.0.13/32" } }],
    );
    assert.deepEqual(
      dependencyEgress.spec.egress.find(({ ports }) => ports.some(({ port }) => port === 443)).to,
      [{ ipBlock: { cidr: "10.43.0.1/32" } }, { ipBlock: { cidr: "10.43.0.2/32" } }],
    );
    assert.ok(!objects.some(({ metadata }) => metadata.name.endsWith("-api-chatgpt-egress")));
  },
);

test(
  "Helm leaves API and Worker egress unrestricted without widening other workloads",
  tooling,
  async () => {
    const objects = await renderObjects();
    const policies = objects.filter(({ kind }) => kind === "NetworkPolicy");
    const selectors = (policy, labels) => {
      const selector = policy.spec.podSelector;
      return (
        Object.entries(selector.matchLabels ?? {}).every(([key, value]) => labels[key] === value) &&
        (selector.matchExpressions ?? []).every(({ key, operator, values }) => {
          assert.equal(operator, "In");
          return values.includes(labels[key]);
        })
      );
    };
    const labelsFor = (component) => ({
      "app.kubernetes.io/name": "openclaw-enterprise",
      "app.kubernetes.io/instance": "oce",
      "app.kubernetes.io/component": component,
    });
    const selected = (component, direction) =>
      policies.filter(
        (policy) =>
          policy.spec.policyTypes.includes(direction) && selectors(policy, labelsFor(component)),
      );
    const allowsAll = (policy) =>
      policy.spec.egress?.some((rule) => Object.keys(rule).length === 0);

    // Kubernetes unions all selected policies: the default deny still selects both control-plane Pods.
    for (const component of ["api", "worker"]) {
      assert.ok(
        selected(component, "Egress").some(({ metadata }) =>
          metadata.name.endsWith("-default-deny"),
        ),
      );
      assert.ok(
        selected(component, "Egress").some(allowsAll),
        `${component} needs unrestricted egress`,
      );
    }
    for (const component of ["initialization", "agent", "sandbox"]) {
      assert.ok(
        !selected(component, "Egress").some(allowsAll),
        `${component} must remain isolated`,
      );
    }
    assert.deepEqual(
      selected("api", "Ingress")
        .map(({ metadata }) => metadata.name)
        .sort(),
      ["openclaw-enterprise-api-ingress", "openclaw-enterprise-default-deny"],
    );
    assert.deepEqual(
      selected("worker", "Ingress").map(({ metadata }) => metadata.name),
      ["openclaw-enterprise-default-deny"],
    );
  },
);

test(
  "managed channel egress packages separate listeners and restricted OCC access",
  tooling,
  async () => {
    await execute(process.execPath, ["deploy/helm/src/generate-channel-egress.ts", "--check"], {
      cwd: repository,
    });
    const defaults = await renderObjects();
    assert.ok(!defaults.some(({ metadata }) => metadata.name === "openclaw-channel-egress"));
    const objects = await renderObjects(channelEgressValues);
    const gateway = findResource(objects, "Gateway", "openclaw-channel-egress");
    assert.equal(gateway.spec.listeners.length, 64);
    assert.equal(new Set(gateway.spec.listeners.map(({ port }) => port)).size, 64);
    const service = findResource(objects, "Service", "openclaw-channel-egress");
    assert.ok(service.spec.ports.every(({ port, targetPort }) => port === targetPort));
    // The API's shared listener can reach OAuth and Graph, but has no bot
    // connector or storage grant. Those targets belong to installed Agent bindings.
    const occPatch = findResource(objects, "EnvoyPatchPolicy", "openclaw-channel-egress-base");
    const listener = occPatch.spec.jsonPatches.find(({ name }) => name.endsWith("/occ"));
    const [rbac] = listener.operation.value.filters[0].typed_config.http_filters;
    const [permission] = rbac.typed_config.rules.policies.destinations.permissions;
    const authorities = permission.and_rules.rules[0].or_rules.rules.map(
      (rule) => rule.and_rules.rules[1].header.string_match.safe_regex.regex,
    );
    assert.deepEqual(
      authorities.filter((regex) => /microsoft|botframework|trafficmanager|sharepoint/.test(regex)),
      [
        String.raw`(?i:login\.microsoftonline\.com):(?:443)`,
        String.raw`(?i:graph\.microsoft\.com):(?:443)`,
      ],
    );
    const fleet = findResource(objects, "NetworkPolicy", "openclaw-channel-egress-fleet");
    assert.deepEqual(
      fleet.spec.ingress.map(({ ports }) => ports[0].port).sort((a, b) => a - b),
      [10000, 19004],
    );
    assert.ok(
      fleet.spec.ingress.every(
        ({ from }) =>
          from[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"] ===
          "openclaw-system",
      ),
    );
    assert.ok(!objects.some(({ metadata }) => metadata.name.includes("slack-proxy")));
    await assert.rejects(
      render({ "api.channelDirectoryProxyUrl": "http://198.51.100.25:3128" }),
      /Legacy Slack proxy settings/,
    );
    for (const override of [
      { "channelEgress.occListenerPort": "010" },
      { "channelEgress.occListenerPort": "65536" },
      { "channelEgress.listenerPortEnd": "10063" },
    ]) {
      await assert.rejects(render({ ...channelEgressValues, ...override }), /channelEgress/);
    }
    // The Worker can read the entire channel CA Secret in Envoy's namespace.
    const sameName = {
      ...channelEgressValues,
      "backend.openshell.operatorSecretName": "gateway-operator",
      "channelEgress.proxyTrust.caSecretName": "gateway-operator",
    };
    await render(sameName);
    await assert.rejects(
      render({ ...sameName, "channelEgress.envoyNamespace": "openclaw-system" }),
      /channelEgress.proxyTrust.caSecretName must name a dedicated Secret.*backend.openshell.operatorSecretName/,
    );
  },
);

test(
  "gatewayRouting.private.remoteNodeCidrs rejects invalid and every-address ranges",
  tooling,
  checkRemoteNodeCidrs,
);

registerDatabaseCaCases({
  render,
  databaseCaValues,
  chatgptValues,
  executionClusterValues,
  externalGatewayRoutingValues,
});

test(
  "OCC can manage private OAuth client Secrets without access to Secrets in the release namespace",
  tooling,
  async () => {
    const releaseNamespace = "oauth-control-plane";
    const objects = await renderObjects({}, { namespace: releaseNamespace });
    const privateNamespaces = new Set();
    for (const [component, verbs] of [
      ["api", ["get", "create", "update", "delete"]],
      ["worker", ["get", "delete"]],
    ]) {
      const pod = findResourceByComponent(objects, "Deployment", component).spec.template.spec;
      const namespace = pod.containers[0].env.find(
        ({ name }) => name === "OCC_INSTALLATION_SECRET_NAMESPACE",
      ).value;
      privateNamespaces.add(namespace);
      // Check the effective RoleBinding for the ServiceAccount the chart actually deploys.
      const binding = objects.find(
        ({ kind, metadata, subjects }) =>
          kind === "RoleBinding" &&
          metadata.namespace === namespace &&
          subjects?.some((subject) => subject.name === pod.serviceAccountName),
      );
      assert.notEqual(namespace, releaseNamespace);
      assert.deepEqual(binding.subjects, [
        {
          kind: "ServiceAccount",
          name: pod.serviceAccountName,
          namespace: releaseNamespace,
        },
      ]);
      const role = objects.find(
        ({ kind, metadata }) =>
          kind === binding.roleRef.kind &&
          metadata.namespace === namespace &&
          metadata.name === binding.roleRef.name,
      );
      assert.deepEqual(role.rules, [{ apiGroups: [""], resources: ["secrets"], verbs }]);
      assert.ok(
        objects.some(({ kind, metadata }) => kind === "Namespace" && metadata.name === namespace),
      );
    }
    assert.equal(privateNamespaces.size, 1);

    // Omitting private storage must remove its grants without disabling the startup Secret.
    const noStore = await renderObjects(
      { "installation.provisionSecretStore": false },
      { namespace: releaseNamespace },
    );
    assert.ok(
      !noStore.some(({ kind, metadata }) =>
        privateNamespaces.has(kind === "Namespace" ? metadata.name : metadata.namespace),
      ),
    );
    const { api, worker, initialization } = controlPlaneWorkloads(noStore);
    for (const container of [
      api.spec.template.spec.containers[0],
      worker.spec.template.spec.containers[0],
      initialization.spec.template.spec.initContainers[0],
    ]) {
      assert.equal(
        container.env.find(({ name }) => name === "OCC_CHART_SECRET_STORE")?.value,
        "false",
      );
      assert.ok(!container.env.some(({ name }) => name === "OCC_INSTALLATION_SECRET_NAMESPACE"));
      assert.ok(container.volumeMounts.some(({ name }) => name === "installation-startup"));
    }
    await assert.rejects(
      render({}, { strings: { "installation.provisionSecretStore": "false" } }),
      /installation.provisionSecretStore must be a boolean/,
    );
  },
);

test(
  "the optional ChatGPT Backend isolates admin credentials and tenant Secrets to the API",
  tooling,
  async () => {
    const { stdout } = await render(chatgptValues);
    const objects = await resources(stdout);
    // The operator-owned admin Secret is available only to the API through its fixed file path.
    const apiPod = findResourceByComponent(objects, "Deployment", "api").spec.template.spec;
    const adminVolume = apiPod.volumes.find(({ name }) => name === "chatgpt-admin");
    assert.deepEqual(adminVolume.secret, {
      secretName: "occ-chatgpt-admin",
      items: [{ key: "admin-key", path: "admin-key" }],
    });
    assert.deepEqual(
      apiPod.containers[0].volumeMounts.find(({ name }) => name === "chatgpt-admin"),
      { name: "chatgpt-admin", mountPath: "/etc/openclaw/chatgpt", readOnly: true },
    );
    const workerPod = findResourceByComponent(objects, "Deployment", "worker").spec.template.spec;
    assert.ok(!workerPod.volumes.some(({ name }) => name === "chatgpt-admin"));
    assert.ok(!workerPod.containers[0].volumeMounts.some(({ name }) => name === "chatgpt-admin"));
    assert.equal(objects.filter(({ kind }) => kind === "Secret").length, 0);

    // Operators bind the limited API role inside individual tenants; no cluster-wide binding is emitted.
    const roles = objects.filter(({ kind }) => kind === "ClusterRole");
    const tenantApiRole = roles.find(({ metadata }) =>
      metadata.name.endsWith("-openclaw-tenant-api"),
    );
    assert.ok(tenantApiRole);
    assert.deepEqual(tenantApiRole.rules, tenantApiRules());
    assert.ok(
      !objects.some(
        ({ kind, roleRef }) =>
          kind === "ClusterRoleBinding" && roleRef.name === tenantApiRole.metadata.name,
      ),
    );
    for (const role of roles.filter(
      ({ metadata }) =>
        metadata.name !== tenantApiRole.metadata.name &&
        !metadata.name.endsWith("-openclaw-tenant-worker"),
    )) {
      for (const rule of role.rules) {
        assert.ok(rule.resources?.includes("secrets") !== true);
      }
    }
  },
);

const signInEnv = /^OCC_AUTH_(GOOGLE_|OIDC_|TRUSTED_PROXY_CIDRS|CLIENT_IP_HEADER)/;

async function signInObjects(overrides) {
  const objects = await renderObjects(overrides);
  const selected = (kind, component) => findResourceByComponent(objects, kind, component);
  const apiEnv = Object.fromEntries(
    selected("Deployment", "api").spec.template.spec.containers[0].env.map(({ name, ...value }) => [
      name,
      value,
    ]),
  );
  return { objects, selected, apiEnv };
}

test(
  "optional Google sign-in reaches only the API through a dedicated Secret",
  tooling,
  async () => {
    const { objects, selected, apiEnv } = await signInObjects({
      ...googleLoginValues,
      ...trustedProxyValues,
    });
    assert.deepEqual(selected("Deployment", "api").spec.strategy, { type: "Recreate" });
    assert.deepEqual(apiEnv.OCC_AUTH_GOOGLE_CLIENT_ID, {
      valueFrom: { secretKeyRef: { name: "occ-google-login", key: "client-id" } },
    });
    assert.deepEqual(apiEnv.OCC_AUTH_GOOGLE_CLIENT_SECRET, {
      valueFrom: { secretKeyRef: { name: "occ-google-login", key: "client-secret" } },
    });
    assert.deepEqual(apiEnv.OCC_AUTH_RECOVERY_USER_ID, { value: "Xk3u9pQ2rT7vW1yZ" });
    assert.deepEqual(apiEnv.OCC_AUTH_TRUSTED_PROXY_CIDRS, { value: "10.42.0.0/16" });
    assert.deepEqual(apiEnv.OCC_AUTH_TRUSTED_PROXY_PRESET, { value: "ingress-nginx" });
    assert.equal(apiEnv.OCC_AUTH_CLIENT_IP_HEADER, undefined);
    // Bootstrap never activates the profile and the worker never signs anyone in.
    const jobs = objects.filter(({ kind }) => kind === "Job");
    assert.ok(jobs.length > 0);
    for (const pod of [
      selected("Deployment", "worker").spec.template.spec,
      ...jobs.map((job) => job.spec.template.spec),
    ]) {
      for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
        assert.ok(!(container.env ?? []).some(({ name }) => signInEnv.test(name)));
      }
    }
    assert.equal(objects.filter(({ kind }) => kind === "Secret").length, 0);
  },
);

test(
  "trusted proxy presets render the client-address header for the API only",
  tooling,
  async () => {
    // Named presets fix x-forwarded-for in the controller; only generic renders a header.
    for (const [overrides, preset, cidrs, header] of [
      [trustedProxyValues, "ingress-nginx", "10.42.0.0/16", undefined],
      [
        { ...trustedProxyValues, "api.trustedProxy.clientAddressHeader": "X-Forwarded-For" },
        "ingress-nginx",
        "10.42.0.0/16",
        undefined,
      ],
      [
        {
          "api.trustedProxy.preset": "aws",
          "api.trustedProxy.cidrs[0]": "10.0.0.0/20",
          "api.trustedProxy.cidrs[1]": "10.0.16.0/20",
        },
        "aws",
        "10.0.0.0/20,10.0.16.0/20",
        undefined,
      ],
      [
        {
          "api.trustedProxy.preset": "generic",
          "api.trustedProxy.cidrs[0]": "fd00:10::/64",
          "api.trustedProxy.clientAddressHeader": "X-Client-Address",
        },
        "generic",
        "fd00:10::/64",
        { value: "x-client-address" },
      ],
      [
        // The controller's header token allows at most 64 characters.
        {
          "api.trustedProxy.preset": "generic",
          "api.trustedProxy.cidrs[0]": "10.42.0.0/16",
          "api.trustedProxy.clientAddressHeader": `x-${"a".repeat(62)}`,
        },
        "generic",
        "10.42.0.0/16",
        { value: `x-${"a".repeat(62)}` },
      ],
      [
        // ::ffff:d.d.d.d is an IPv4 address after the API rewrites it, so /32 stays valid.
        {
          "api.trustedProxy.preset": "generic",
          "api.trustedProxy.cidrs[0]": "::ffff:192.0.2.1/32",
          "api.trustedProxy.clientAddressHeader": "X-Client-Address",
        },
        "generic",
        "::ffff:192.0.2.1/32",
        { value: "x-client-address" },
      ],
    ]) {
      const { selected, apiEnv } = await signInObjects(overrides);
      assert.deepEqual(apiEnv.OCC_AUTH_TRUSTED_PROXY_CIDRS, { value: cidrs });
      assert.deepEqual(apiEnv.OCC_AUTH_TRUSTED_PROXY_PRESET, { value: preset });
      assert.deepEqual(apiEnv.OCC_AUTH_CLIENT_IP_HEADER, header);
      assert.ok(!Object.keys(apiEnv).some((name) => name.startsWith("OCC_AUTH_GOOGLE_")));
      const worker = selected("Deployment", "worker").spec.template.spec.containers[0];
      assert.ok(!worker.env.some(({ name }) => signInEnv.test(name)));
    }
  },
);

test(
  "the real Helm renderer rejects sign-in and trusted proxy misconfigurations",
  tooling,
  async () => {
    for (const [description, override, message] of [
      [
        "Google sign-in without a recovery user",
        { "auth.google.enabled": "true" },
        /auth\.google\.enabled requires auth\.recoveryUserId/,
      ],
      [
        "a recovery user without Google or OIDC sign-in",
        { "auth.recoveryUserId": "Xk3u9pQ2rT7vW1yZ" },
        /auth\.recoveryUserId requires auth\.google\.enabled or auth\.oidc\.enabled/,
      ],
      [
        "Google sign-in with an invalid recovery user",
        { ...googleLoginValues, "auth.recoveryUserId": "admin@example.invalid" },
        /auth\.recoveryUserId must be/,
      ],
      [
        "Google sign-in sharing the Better Auth Secret",
        { ...googleLoginValues, "auth.google.secretName": "occ-auth" },
        /dedicated Secret/,
      ],
      [
        "Google sign-in sharing the database Secret",
        { ...googleLoginValues, "auth.google.secretName": "occ-database" },
        /dedicated Secret/,
      ],
      [
        "Google sign-in sharing the installation Secret",
        { ...googleLoginValues, "auth.google.secretName": "occ-installation-startup" },
        /dedicated Secret/,
      ],
      [
        "Google sign-in reusing one Secret key",
        { ...googleLoginValues, "auth.google.clientSecretKey": "client-id" },
        /different Secret keys/,
      ],
      [
        "Google sign-in without a client ID key",
        { ...googleLoginValues, "auth.google.clientIdKey": "" },
        /client ID key/,
      ],
      [
        "Google sign-in over HTTP",
        { ...googleLoginValues, "auth.baseUrl": "http://occ.example.invalid" },
        /HTTPS auth\.baseUrl/,
      ],
      [
        "Google sign-in with shared native admin cookies",
        { ...googleLoginValues, ...agentNativeAdminValues },
        /agentNativeAdmin\.enabled: false/,
      ],
      [
        "an unknown trusted proxy preset",
        { ...trustedProxyValues, "api.trustedProxy.preset": "haproxy" },
        /ingress-nginx, aws, or generic/,
      ],
      [
        "a trusted proxy preset without CIDRs",
        { "api.trustedProxy.preset": "ingress-nginx" },
        /requires api\.trustedProxy\.cidrs/,
      ],
      [
        "trusted proxy CIDRs without a preset",
        { "api.trustedProxy.cidrs[0]": "10.42.0.0/16" },
        /require api\.trustedProxy\.preset/,
      ],
      [
        "a client-address header without a preset",
        { "api.trustedProxy.clientAddressHeader": "x-real-ip" },
        /require api\.trustedProxy\.preset/,
      ],
      [
        "a generic trusted proxy without a header",
        { ...trustedProxyValues, "api.trustedProxy.preset": "generic" },
        /generic requires api\.trustedProxy\.clientAddressHeader/,
      ],
      [
        "a trusted proxy for every IPv4 peer",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "0.0.0.0/0" },
        /nonzero prefix/,
      ],
      [
        "a trusted proxy for every IPv6 peer",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "::/0" },
        /nonzero prefix/,
      ],
      [
        "a trusted proxy hostname",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "ingress.example.invalid" },
        /nonzero prefix/,
      ],
      [
        "a trusted proxy with an invalid IPv4 address",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "10.420.0.0/16" },
        /invalid IPv4 address/,
      ],
      [
        "a trusted proxy with a leading-zero IPv4 address",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "01.2.3.4/32" },
        /invalid IPv4 address/,
      ],
      [
        "a trusted proxy with a malformed IPv6 address",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "a:/64" },
        /invalid IPv6 address/,
      ],
      [
        "a trusted proxy with more than one IPv6 compression",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": ":::/64" },
        /invalid IPv6 address/,
      ],
      [
        "a trusted proxy with too many IPv6 groups",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "1:2:3:4:5:6:7:8:9/64" },
        /invalid IPv6 address/,
      ],
      [
        "a trusted proxy with a dotted tail before compression",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "1.2.3.4::/96" },
        /invalid IPv6 address/,
      ],
      [
        "an IPv4-mapped trusted proxy with an IPv6 prefix",
        { ...trustedProxyValues, "api.trustedProxy.cidrs[0]": "::ffff:192.0.2.1/128" },
        /prefix must be 1 through 32/,
      ],
      [
        "the internal client-address header",
        { ...trustedProxyValues, "api.trustedProxy.clientAddressHeader": "X-OCC-Client-IP" },
        /cannot be x-occ-client-ip/,
      ],
      [
        "the cookie header as a client address",
        { ...trustedProxyValues, "api.trustedProxy.clientAddressHeader": "cookie" },
        /cannot be cookie/,
      ],
      [
        "a structured Forwarded header as a client address",
        { ...trustedProxyValues, "api.trustedProxy.clientAddressHeader": "Forwarded" },
        /cannot be forwarded/,
      ],
      [
        "a client-address header list",
        {
          ...trustedProxyValues,
          "api.trustedProxy.clientAddressHeader": "x-real-ip x-forwarded-for",
        },
        /single HTTP header name/,
      ],
      [
        "a client-address header longer than the controller accepts",
        {
          "api.trustedProxy.preset": "generic",
          "api.trustedProxy.cidrs[0]": "10.42.0.0/16",
          "api.trustedProxy.clientAddressHeader": `x-${"a".repeat(63)}`,
        },
        /single HTTP header name of at most 64 characters/,
      ],
      [
        "an API key header as a client address",
        {
          "api.trustedProxy.preset": "generic",
          "api.trustedProxy.cidrs[0]": "10.42.0.0/16",
          "api.trustedProxy.clientAddressHeader": "X-API-Key",
        },
        /cannot be x-api-key/,
      ],
      [
        "a named preset with another client-address header",
        { ...trustedProxyValues, "api.trustedProxy.clientAddressHeader": "X-Real-IP" },
        /ingress-nginx reads x-forwarded-for; use the generic preset for x-real-ip/,
      ],
    ]) {
      await assert.rejects(
        render(override),
        ({ code, stderr }) => code !== 0 && message.test(stderr),
        description,
      );
    }
  },
);

test("the chart refuses administrator emails the bootstrap Job refuses", tooling, async () => {
  const message = /bootstrap\.adminEmail must contain a valid administrator email/;
  for (const email of [
    "",
    " ",
    "not-an-email",
    "a@b",
    "a@b.",
    "a@.com",
    "a@b c.com",
    "a@b\u00A0c.com",
    "a@b\u000Bc.com",
  ]) {
    await assert.rejects(
      render({}, { strings: { "bootstrap.adminEmail": email } }),
      ({ code, stderr }) => code !== 0 && message.test(stderr),
      JSON.stringify(email),
    );
  }
  for (const email of [
    "admin@example.invalid",
    " Admin@Example.COM ",
    "a@b.com ",
    "\nadmin@example.com",
    "\uFEFFadmin@example.com",
    "\u0085a@b.com",
  ]) {
    const objects = await renderObjects({}, { strings: { "bootstrap.adminEmail": email } });
    const job = findResourceByComponent(objects, "Job", "initialization");
    const value = job.spec.template.spec.containers
      .find((container) => container.name === "bootstrap")
      .env.find((entry) => entry.name === "OCC_BOOTSTRAP_ADMIN_EMAIL").value;
    assert.equal(value, email);
  }
});

test(
  "the chart validates precreated bootstrap Secret names and projects custom keys",
  tooling,
  async () => {
    const message =
      /bootstrap\.credentials\.secretName must be a DNS subdomain of at most 253 characters/;
    const longest = "a".repeat(253);
    for (const secretName of ["Bootstrap", "secret_name", "secret-", ".secret", "a".repeat(254)]) {
      await assert.rejects(
        render({}, { strings: { "bootstrap.credentials.secretName": secretName } }),
        ({ code, stderr }) => code !== 0 && message.test(stderr),
        JSON.stringify(secretName),
      );
    }
    const objects = await renderObjects(
      {},
      {
        strings: {
          "bootstrap.credentials.secretName": longest,
          "bootstrap.credentials.passwordKey": "human-password",
          "bootstrap.credentials.serviceKeyKey": "automation-key",
        },
      },
    );
    const job = findResourceByComponent(objects, "Job", "initialization");
    const volume = job.spec.template.spec.volumes.find(
      ({ name }) => name === "bootstrap-credentials",
    );
    assert.deepEqual(volume.secret, {
      secretName: longest,
      items: [
        { key: "human-password", path: "admin-password" },
        { key: "automation-key", path: "admin-service-key" },
      ],
    });
  },
);

// Findings 1065 and 1066: every Secret or ConfigMap name an operator sets, and the GatewayClass,
// must be a Kubernetes resource name (the profile renderer's resourceNameRule), so a malformed
// one fails at template time instead of in the cluster.
const oidcLoginValues = {
  "auth.oidc.enabled": "true",
  "auth.recoveryUserId": "recovery-admin_1",
  "auth.oidc.issuer": "https://tenant.idp.example.test/",
  "auth.oidc.authorizationUrl": "https://tenant.idp.example.test/authorize",
  "auth.oidc.tokenUrl": "https://tenant.idp.example.test/oauth/token",
  "auth.oidc.jwksUrl": "https://tenant.idp.example.test/.well-known/jwks.json",
};
for (const [field, enable = {}] of [
  ["installation.secretName"],
  ["database.secretName"],
  ["auth.secretName"],
  ["database.caSecretName", databaseCaValues],
  ["auth.google.secretName", googleLoginValues],
  ["auth.google.secretName", { "auth.google.enabled": "true", "auth.recoveryUserId": "r1" }],
  ["auth.oidc.secretName", oidcLoginValues],
  ["backend.chatgpt.secretName", chatgptValues],
  ["gatewayRouting.private.apiKeySecretName", gatewayRoutingValues],
  ["gatewayRouting.private.tlsSecretName", gatewayRoutingValues],
  ["gatewayRouting.gatewayClassName", gatewayRoutingValues],
  ["gatewayRouting.private.issuerRef.name", externalGatewayRoutingValues],
  [
    "gatewayRouting.private.caSecretName",
    { ...externalGatewayRoutingValues, "gatewayRouting.private.caSecretKey": "ca.crt" },
  ],
  ["gatewayRouting.public.tlsSecretName", sandboxValues],
  ["executionCluster.apiKubeconfigSecretName", executionClusterValues],
  ["executionCluster.workerKubeconfigSecretName", executionClusterValues],
  ...[
    "registryConfigMapName",
    "serviceConfigSecretName",
    "appKeySecretName",
    "tlsSecretName",
    "publicCaSecretName",
  ].map((key) => [`repositoryCredentials.${key}`, repositoryCredentialValues]),
  ["logging.collector.configSecretName", productionCollectorValues],
  ["logging.collector.envSecretName", productionCollectorValues],
]) {
  test(`the chart refuses a malformed ${field} with the resource name rule`, tooling, async () => {
    const message = new RegExp(
      `${field.replaceAll(".", "\\.")} must be a Kubernetes resource name of at most 253 characters`,
    );
    for (const name of ["Bad_Name", "-secret", "secret.", "a".repeat(254)]) {
      await assert.rejects(
        render(enable, { strings: { [field]: name } }),
        ({ code, stderr }) => code !== 0 && message.test(stderr),
        `${field}: ${name.length > 40 ? `${name.length} characters` : name}`,
      );
    }
    for (const name of ["occ.custom-secret-v2", "s".repeat(253)]) {
      const { stdout } = await render(enable, { strings: { [field]: name } });
      assert.match(stdout, new RegExp(`\\b${name.replaceAll(".", "\\.")}\\b`), field);
    }
  });
}

registerDedicatedSecretCases({
  render,
  chatgptValues,
  googleLoginValues,
  databaseCaValues,
  externalGatewayRoutingValues,
  sandboxValues,
  gatewayRootSecret: rootSecretName("openclaw-system", "oce-agent-gateways"),
});

test(
  "the real Helm renderer rejects mutable images, broad dependencies, and shared credentials",
  tooling,
  async () => {
    // Helm accepts dotted and overlong --namespace values, but Kubernetes
    // Namespace admission requires a single DNS-1123 label of at most 63.
    for (const namespace of ["openclaw.system", "a".repeat(64), "a".repeat(253)]) {
      await assert.rejects(
        render({}, { namespace }),
        /Helm release namespace must be a DNS-1123 label of at most 63 characters/,
      );
    }
    for (const namespace of ["1system", "0", "a".repeat(63)]) {
      const objects = await renderObjects(externalGatewayRoutingValues, { namespace });
      const gateway = objects.find((object) => object.kind === "Gateway");
      assert.equal(gateway.metadata.namespace, namespace);
    }
    for (const [description, override, message] of productionChartRendererRefusalCases({
      agentNativeAdminValues,
      chatgptValues,
      externalGatewayRoutingValues,
      gatewayRootSecret: rootSecretName("openclaw-system", "oce-agent-gateways"),
      gatewayRoutingValues,
      googleLoginValues,
    })) {
      // Rejection comes from the actual Helm templates, not a reimplemented test validator.
      await assert.rejects(
        render(override),
        ({ code, stderr }) => code !== 0 && stderr.length > 0 && (!message || message.test(stderr)),
        description,
      );
    }
    for (const [provider, override] of [
      ["google", { ...googleLoginValues, "auth.google.clientIdKey": ".hidden" }],
      [
        "oidc",
        {
          "auth.oidc.enabled": "true",
          "auth.recoveryUserId": "recovery-admin_1",
          "auth.oidc.issuer": "https://tenant.idp.example.test/",
          "auth.oidc.authorizationUrl": "https://tenant.idp.example.test/authorize",
          "auth.oidc.tokenUrl": "https://tenant.idp.example.test/oauth/token",
          "auth.oidc.jwksUrl": "https://tenant.idp.example.test/.well-known/jwks.json",
          "auth.oidc.clientSecretKey": "a".repeat(253),
        },
      ],
    ]) {
      assert.match(
        (await render(override)).stdout,
        new RegExp(`OCC_AUTH_${provider.toUpperCase()}`),
      );
    }
    assert.match(
      (await render({ ...chatgptValues, "backend.chatgpt.key": ".hidden" })).stdout,
      /key: "\.hidden"/,
    );
    // OCI SHA-256 digests are `sha256` and lowercase hex; containerd refuses other
    // spellings at pull time. The uppercase algorithm was already refused; uppercase hex
    // was not.
    for (const image of [
      `registry.example/controller@sha256:${"A".repeat(64)}`,
      `registry.example/controller@SHA256:${"a".repeat(64)}`,
      `registry.example.invalid/foo+bar@sha256:${"a".repeat(64)}`,
    ]) {
      await assert.rejects(
        render({ "images.controller": image }),
        ({ code, stderr }) =>
          code !== 0 &&
          stderr.includes(
            "images.controller must be an approved immutable SHA-256 image reference",
          ),
        image,
      );
    }
    const underscored = `registry.example.invalid/foo_bar@sha256:${"a".repeat(64)}`;
    assert.match((await render({ "images.controller": underscored })).stdout, /foo_bar@sha256:/);
  },
);

test("bootstrap credential Secret keys reject YAML booleans and numbers", tooling, async () => {
  await checkBootstrapKeyYamlScalars();
});

test(
  "Gateway membership selectors keep a numeric-looking route label a string",
  tooling,
  async () => {
    // sha256("tenant-407/oce-agent-gateways") starts with 8006922111e0, which YAML
    // reads as a float unless the template quotes it; the API rejects a non-string label.
    const namespace = "tenant-407";
    const label = routeNamespaceLabel(namespace, "oce-agent-gateways");
    assert.match(label, /^[0-9]+e[0-9]+$/);
    const objects = await renderObjects(
      { ...gatewayRoutingValues, ...channelEgressValues },
      { namespace },
    );
    const values = [];
    const collect = (value) => {
      if (Array.isArray(value)) {
        value.forEach(collect);
      } else if (value !== null && typeof value === "object") {
        for (const [key, nested] of Object.entries(value)) {
          if (key === "openclaw-enterprise.io/gateway") {
            values.push(nested);
          } else {
            collect(nested);
          }
        }
      }
    };
    collect(objects);
    assert.ok(values.length >= 4);
    assert.deepEqual(new Set(values), new Set([label]));
  },
);

// Kubernetes names, namespaces, Secret keys and label values are strings. Collect every
// one that a numeric- or boolean-looking value could reach so a missing quote fails here.
function nonStringIdentifiers(objects) {
  const identifierKeys = new Set(["name", "namespace", "secretName", "key", "claimName"]);
  const labelMaps = new Set(["labels", "matchLabels", "selector"]);
  const found = [];
  const visit = (value, path, parentKey) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`, parentKey));
    } else if (value !== null && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        const nestedPath = `${path}.${key}`;
        if (
          (identifierKeys.has(key) || labelMaps.has(parentKey)) &&
          (nested === null || typeof nested !== "object") &&
          typeof nested !== "string"
        ) {
          found.push(`${nestedPath}=${JSON.stringify(nested)}`);
        }
        visit(nested, nestedPath, key);
      }
    }
  };
  for (const object of objects) {
    visit(object, `${object.kind}/${object.metadata.name}`, undefined);
  }
  return found;
}

test(
  "numeric- and boolean-looking names, keys and namespaces render as strings",
  tooling,
  async () => {
    const features = {
      ...productionCollectorValues,
      ...channelEgressValues,
      ...chatgptValues,
      ...repositoryCredentialValues,
      ...gatewayRoutingValues,
      ...databaseCaValues,
      "gatewayRouting.public.domains[0].purpose": "sandbox",
      "gatewayRouting.public.domains[0].hostname": "*.previews.example.test",
      "gatewayRouting.public.ingressPeers[0].ipBlock.cidr": "192.0.2.0/24",
      "gatewayRouting.private.hostname": "private.example.test",
      "agentNativeAdmin.enabled": "true",
      "agentNativeAdmin.domain": "agents.example.invalid",
      "executionCluster.enabled": "true",
    };
    // Every value is a valid Kubernetes name or Secret key that plain YAML reads as a
    // number, boolean or null.
    const strings = {
      "installation.secretName": "407",
      "installation.key": "true",
      "auth.secretName": "1e3",
      "auth.secretKey": "1",
      "database.secretName": "null",
      "database.appUrlKey": "2",
      "database.migrationUrlKey": "3",
      "database.caSecretName": "on",
      "database.caKey": "4",
      "backend.chatgpt.secretName": "1.5",
      "backend.chatgpt.key": "off",
      "bootstrap.credentials.secretName": "408",
      "api.clients[0].namespace": "2024",
      "dns.namespace": "true",
      "gatewayRouting.gatewayName": "409",
      "gatewayRouting.envoyNamespace": "1e4",
      "gatewayRouting.private.apiKeySecretName": "false",
      "gatewayRouting.private.tlsSecretName": "1e5",
      "gatewayRouting.public.tlsSecretName": "yes",
      "repositoryCredentials.serviceName": "no",
      "repositoryCredentials.serviceConfigSecretName": "11",
      "repositoryCredentials.serviceConfigKey": "true",
      "repositoryCredentials.appKeySecretName": "12",
      "repositoryCredentials.appKeyKey": "5",
      "repositoryCredentials.tlsSecretName": "13",
      "repositoryCredentials.publicCaSecretName": "14",
      "repositoryCredentials.publicCaKey": "6",
      "repositoryCredentials.registryConfigMapName": "15",
      "repositoryCredentials.registryKey": "7",
      "channelEgress.serviceName": "y",
      "executionCluster.apiKubeconfigSecretName": "21",
      "executionCluster.workerKubeconfigSecretName": "22",
      "executionCluster.kubeconfigKey": "true",
      "logging.collector.configSecretName": "31",
      "logging.collector.envSecretName": "32",
    };
    for (const [release, namespace] of [
      ["407", "1e3"],
      ["true", "null"],
    ]) {
      const objects = await renderObjects(features, { release, namespace, strings });
      assert.ok(objects.length > 40);
      assert.deepEqual(nonStringIdentifiers(objects), [], `${release}/${namespace}`);
    }

    const execution = await resources(
      (
        await execute(
          helm,
          [
            "template",
            "407",
            "deploy/helm/openclaw-execution",
            "--namespace",
            "1e3",
            "--set",
            "routing.hostname=agents.example.invalid",
            "--set",
            "routing.gatewayClassName=private-envoy-gateway",
            "--set",
            "routing.tlsSecretName=agents-tls",
            "--set",
            "routing.controlPlaneCidrs[0]=198.51.100.0/24",
            "--set-string",
            "routing.gatewayName=409",
            "--set-string",
            "routing.envoyNamespace=1e4",
            "--set-string",
            "dns.namespace=true",
          ],
          { cwd: repository, env: goToolEnvironment(), maxBuffer: 2_000_000 },
        )
      ).stdout,
    );
    assert.deepEqual(nonStringIdentifiers(execution), []);
  },
);

test("default routing refuses missing operator configuration", tooling, async () => {
  // Omitting the switch must still require both operator-owned prerequisite names.
  const options = { omit: ["gatewayRouting.enabled"] };
  await assert.rejects(
    render({}, options),
    /gatewayRouting\.gatewayClassName must reference an operator-created GatewayClass/,
  );
  await assert.rejects(
    render({ "gatewayRouting.gatewayClassName": "eg" }, options),
    /gatewayRouting\.private\.apiKeySecretName must reference an operator-created Opaque Secret/,
  );
});

function deploymentPodSpec(objects, component) {
  return objects.find(
    ({ kind, metadata }) =>
      kind === "Deployment" && metadata.labels["app.kubernetes.io/component"] === component,
  ).spec.template.spec;
}

test(
  "private Envoy Gateway routing defaults on with automatic CA and deterministic hostnames",
  tooling,
  async (t) => {
    const gatewayName = "oce-agent-gateways";
    const gatewayNamespace = "openclaw-system";
    const envoyNamespace = "envoy-gateway-system";
    const label = routeNamespaceLabel(gatewayNamespace, gatewayName);
    const serviceName = gatewayServiceName(gatewayNamespace, gatewayName);
    const hostname = defaultGatewayHostname(gatewayNamespace, gatewayName, envoyNamespace);
    const rootSecret = rootSecretName(gatewayNamespace, gatewayName);
    const image = `registry.example.invalid/envoy@sha256:${"b".repeat(64)}`;
    const configured = await renderObjects(
      {
        ...gatewayRoutingValues,
        ...controlPlaneSelectorValues,
        "gatewayRouting.envoyImage": image,
      },
      { omit: ["gatewayRouting.enabled"] },
    );
    const alternateNamespace = "openclaw-alt";
    const alternateObjects = await renderObjects(gatewayRoutingValues, {
      namespace: alternateNamespace,
    });
    const envoyPolicyName = envoyNetworkPolicyName("oce", gatewayNamespace, gatewayName);
    const alternateEnvoyPolicyName = envoyNetworkPolicyName("oce", alternateNamespace, gatewayName);
    assert.notEqual(envoyPolicyName, alternateEnvoyPolicyName);
    assert.match(envoyPolicyName, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
    assert.ok(envoyPolicyName.length <= 63);
    // Truncating a dotted release name can leave a trailing "." (finding 2338).
    for (const release of [`${"a".repeat(33)}.b`, `${"a".repeat(33)}-b`]) {
      const names = (await renderObjects(gatewayRoutingValues, { release }))
        .filter(({ kind }) => kind === "NetworkPolicy")
        .map(({ metadata }) => metadata.name)
        .filter((name) => name.endsWith("-envoy-dataplane"));
      assert.equal(names.length, 1);
      assert.match(names[0], new RegExp(`^${"a".repeat(33)}-[0-9a-f]{12}-envoy-dataplane$`));
    }
    assert.ok(
      alternateObjects.some(
        ({ kind, metadata }) =>
          kind === "NetworkPolicy" &&
          metadata.namespace === envoyNamespace &&
          metadata.name === alternateEnvoyPolicyName,
      ),
    );

    for (const component of ["api", "worker"]) {
      const pod = deploymentPodSpec(configured, component);
      const apiKeyVolume = pod.volumes.find(({ name }) => name === "gateway-api-key");
      const caVolume = pod.volumes.find(({ name }) => name === "gateway-ca");
      const apiKeyMount = pod.containers[0].volumeMounts.find(
        ({ name }) => name === "gateway-api-key",
      );
      const caMount = pod.containers[0].volumeMounts.find(({ name }) => name === "gateway-ca");
      const apiKeyPath = pod.containers[0].env.find(
        ({ name }) => name === "OCC_GATEWAY_API_KEY_PATH",
      );
      const caPath = pod.containers[0].env.find(({ name }) => name === "NODE_EXTRA_CA_CERTS");
      assert.deepEqual(apiKeyVolume.secret, {
        secretName: "occ-gateway-api-key",
        items: [{ key: "occ", path: "key" }],
      });
      assert.deepEqual(caVolume.secret, {
        secretName: rootSecret,
        items: [{ key: "tls.crt", path: "ca.crt" }],
      });
      assert.deepEqual(apiKeyMount, {
        name: "gateway-api-key",
        mountPath: "/etc/openclaw/gateway-api-key",
        readOnly: true,
      });
      assert.deepEqual(caMount, {
        name: "gateway-ca",
        mountPath: "/etc/openclaw/gateway-ca",
        readOnly: true,
      });
      assert.equal(apiKeyPath.value, "/etc/openclaw/gateway-api-key/key");
      assert.equal(caPath.value, "/etc/openclaw/gateway-ca/ca.crt");
    }

    const envoyProxy = configured.find(({ kind }) => kind === "EnvoyProxy");
    assert.equal(envoyProxy.metadata.name, gatewayName);
    assert.equal(envoyProxy.metadata.namespace, gatewayNamespace);
    assert.equal(envoyProxy.spec.provider.kubernetes.envoyDeployment.container.image, image);
    const envoyImageOnly = findResource(
      await renderObjects({ ...gatewayRoutingValues, "gatewayRouting.envoyImage": image }),
      "EnvoyProxy",
      gatewayName,
    );
    assert.deepEqual(envoyImageOnly.spec.provider.kubernetes.envoyDeployment, {
      container: { image },
    });
    const unpinned = findResource(alternateObjects, "EnvoyProxy", gatewayName);
    assert.equal(unpinned.spec.provider.kubernetes.envoyDeployment?.container?.image, undefined);
    const emptyEnvoyImage = findResource(
      await renderObjects({ ...gatewayRoutingValues, "gatewayRouting.envoyImage": "" }),
      "EnvoyProxy",
      gatewayName,
    );
    assert.equal(emptyEnvoyImage.spec.provider.kubernetes.envoyDeployment, undefined);
    await assert.rejects(
      renderObjects({ ...gatewayRoutingValues, "gatewayRouting.envoyImage": "envoy:latest" }),
      /gatewayRouting.envoyImage must be an approved immutable SHA-256 image reference/,
    );
    const envoyImageDir = await temporaryDirectory(t, "envoy-image-type-");
    for (const [index, invalidEnvoyImage] of [false, 0, [], {}].entries()) {
      const valuesFile = join(envoyImageDir, `invalid-${index}.json`);
      await writeFile(
        valuesFile,
        JSON.stringify({ gatewayRouting: { envoyImage: invalidEnvoyImage } }),
        { mode: 0o600 },
      );
      await assert.rejects(
        renderObjects(gatewayRoutingValues, { valuesFiles: [valuesFile] }),
        /gatewayRouting\.envoyImage must be a string/,
      );
    }
    // The credential-checking proxy must stay on the trusted control-plane pool.
    assert.deepEqual(envoyProxy.spec.provider.kubernetes.envoyDeployment?.pod?.nodeSelector, {
      "oce-role": "control",
    });
    assert.deepEqual(envoyProxy.spec.provider.kubernetes.envoyService, {
      name: serviceName,
      type: "ClusterIP",
    });

    const gateway = configured.find(({ kind }) => kind === "Gateway");
    assert.equal(gateway.metadata.name, gatewayName);
    assert.equal(gateway.metadata.namespace, gatewayNamespace);
    assert.equal(gateway.spec.gatewayClassName, "private-envoy-gateway");
    assert.equal(gateway.spec.listeners[0].hostname, hostname);
    assert.deepEqual(gateway.spec.listeners[0].allowedRoutes, {
      namespaces: {
        from: "Selector",
        selector: { matchLabels: { "openclaw-enterprise.io/gateway": label } },
      },
      kinds: [{ group: "gateway.networking.k8s.io", kind: "HTTPRoute" }],
    });

    const bootstrapIssuer = findResource(configured, "Issuer", `${serviceName}-bootstrap`);
    assert.deepEqual(bootstrapIssuer.spec, { selfSigned: {} });
    const caIssuer = findResource(configured, "Issuer", `${serviceName}-ca`);
    assert.deepEqual(caIssuer.spec, { ca: { secretName: rootSecret } });

    const rootCertificate = findResource(configured, "Certificate", rootSecret);
    assert.deepEqual(rootCertificate.spec, {
      isCA: true,
      commonName: rootSecret,
      secretName: rootSecret,
      duration: "87600h",
      renewBefore: "720h",
      privateKey: { algorithm: "ECDSA", size: 256, rotationPolicy: "Never" },
      issuerRef: { name: `${serviceName}-bootstrap`, kind: "Issuer", group: "cert-manager.io" },
    });

    const leafCertificate = findResource(configured, "Certificate", `${gatewayName}-tls`);
    assert.deepEqual(leafCertificate.spec, {
      secretName: `${gatewayName}-tls`,
      duration: "2160h",
      renewBefore: "720h",
      dnsNames: [hostname],
      issuerRef: { name: `${serviceName}-ca`, kind: "Issuer", group: "cert-manager.io" },
    });

    const securityPolicy = configured.find(({ kind }) => kind === "SecurityPolicy");
    assert.deepEqual(securityPolicy.spec, {
      targetRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name: gatewayName }],
      apiKeyAuth: {
        credentialRefs: [{ group: "", kind: "Secret", name: "occ-gateway-api-key" }],
        extractFrom: [{ headers: ["x-api-key"] }],
        sanitize: true,
      },
    });

    const dataplaneLabels = {
      "app.kubernetes.io/component": "proxy",
      "app.kubernetes.io/managed-by": "envoy-gateway",
      "app.kubernetes.io/name": "envoy",
      "gateway.envoyproxy.io/owning-gateway-namespace": gatewayNamespace,
      "gateway.envoyproxy.io/owning-gateway-name": gatewayName,
    };
    const envoyPolicy = findResource(configured, "NetworkPolicy", envoyPolicyName);
    assert.equal(envoyPolicy.metadata.namespace, envoyNamespace);
    assert.deepEqual(envoyPolicy.spec.podSelector.matchLabels, dataplaneLabels);
    assert.deepEqual(envoyPolicy.spec.ingress, [
      {
        from: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": gatewayNamespace } },
            podSelector: {
              matchLabels: {
                "app.kubernetes.io/name": "openclaw-enterprise",
                "app.kubernetes.io/instance": "oce",
              },
              matchExpressions: [
                { key: "app.kubernetes.io/component", operator: "In", values: ["api", "worker"] },
              ],
            },
          },
          {
            namespaceSelector: { matchLabels: { "openclaw-enterprise.io/gateway": label } },
            podSelector: { matchLabels: { "openclaw.dev/workload-role": "agent" } },
          },
          {
            namespaceSelector: { matchLabels: { "openclaw-enterprise.io/gateway": label } },
            podSelector: { matchLabels: { "openshell.ai/boundary-role": "supervisor" } },
          },
        ],
        ports: [{ protocol: "TCP", port: 10443 }],
      },
    ]);
    assert.deepEqual(envoyPolicy.spec.egress, [
      {
        to: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
            podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
          },
        ],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
          { protocol: "UDP", port: 5353 },
          { protocol: "TCP", port: 5353 },
        ],
      },
      {
        to: [
          {
            namespaceSelector: { matchLabels: { "openclaw-enterprise.io/gateway": label } },
            podSelector: { matchLabels: { "openclaw.dev/workload-role": "gateway" } },
          },
        ],
        ports: [{ protocol: "TCP", port: 8080 }],
      },
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": envoyNamespace },
            },
            podSelector: {
              matchLabels: {
                "control-plane": "envoy-gateway",
                "app.kubernetes.io/name": "gateway-helm",
              },
            },
          },
        ],
        ports: [{ protocol: "TCP", port: 18000 }],
      },
    ]);

    const roles = configured.filter(({ kind }) => kind === "ClusterRole");
    const tenantWorker = roles.find(({ metadata }) =>
      metadata.name.endsWith("-openclaw-tenant-worker"),
    );
    const tenantApi = roles.find(({ metadata }) => metadata.name.endsWith("-openclaw-tenant-api"));
    assert.deepEqual(
      tenantWorker.rules.find(({ resources }) => resources.includes("secrets")),
      {
        apiGroups: [""],
        resources: ["secrets"],
        verbs: ["get", "create", "update", "patch", "delete"],
      },
    );
    assert.ok(
      !configured.some(
        ({ kind, roleRef }) =>
          kind === "ClusterRoleBinding" && roleRef.name === tenantWorker.metadata.name,
      ),
    );
    assert.deepEqual(
      tenantWorker.rules.find(({ resources }) => resources.includes("httproutes")),
      {
        apiGroups: ["gateway.networking.k8s.io"],
        resources: ["httproutes"],
        verbs: ["get", "create", "patch", "delete"],
      },
    );
    assert.ok(!tenantApi.rules.some(({ resources }) => resources.includes("httproutes")));
    assert.equal(
      configured.some(({ kind }) => kind === "ConfigMap"),
      false,
    );
    assert.equal(
      configured.some(({ kind }) => kind === "Secret"),
      false,
    );
  },
);

registerExternalGatewayTrustCase({
  externalGatewayRoutingValues,
  serviceName: gatewayServiceName("openclaw-system", "oce-agent-gateways"),
  rootSecret: rootSecretName("openclaw-system", "oce-agent-gateways"),
});

registerExistingSecretGatewayTlsCase({
  rootSecret: rootSecretName("openclaw-system", "oce-agent-gateways"),
});

test("Collector exporter ports preserve decimal meaning in Kubernetes YAML", tooling, async () => {
  const field = "logging.collector.exporter.port";
  for (const value of ["03100", "0443", "010", "00080", "0", "65536", "18446744073709551617"]) {
    await assert.rejects(
      render(productionCollectorValues, { strings: { [field]: value } }),
      /logging\.collector\.exporter\.port must be an integer TCP port from 1 to 65535/,
      `Must refuse noncanonical or out-of-range exporter port: ${value}`,
    );
  }
  for (const value of ["1", "3100", "65535"]) {
    const objects = await renderObjects(productionCollectorValues, { strings: { [field]: value } });
    const policy = findResource(objects, "NetworkPolicy", "openclaw-enterprise-collector-egress");
    assert.deepEqual(policy.spec.egress.at(-1).ports, [{ protocol: "TCP", port: Number(value) }]);
  }
  const numeric = await renderObjects({ ...productionCollectorValues, [field]: 3100 });
  assert.deepEqual(
    numeric
      .find(({ metadata }) => metadata.name === "openclaw-enterprise-collector-egress")
      .spec.egress.at(-1).ports,
    [{ protocol: "TCP", port: 3100 }],
  );
});

registerControlPlaneSelectorValuesCase();

registerExecutionGatewayHostnameCase();

registerExecutionPortAndDnsCase();

test(
  "OpenShell management and operator TLS mount only in the selected control plane processes",
  tooling,
  async () => {
    const volumeOwners = (objects, volumeName) =>
      objects
        .filter(({ kind }) => kind === "Deployment" || kind === "Job")
        .filter(({ spec }) => spec.template.spec.volumes?.some(({ name }) => name === volumeName))
        .map(({ metadata }) => metadata.name)
        .sort();

    const defaults = await renderObjects();
    assert.deepEqual(volumeOwners(defaults, "openshell-client"), []);
    assert.deepEqual(volumeOwners(defaults, "openshell-operator"), []);
    const values = {
      ...repositoryCredentialValues,
      "backend.openshell.clientSecretName": "dedicated-openshell-admin",
      "backend.openshell.operatorSecretName": "dedicated-openshell-operator",
    };
    const objects = await renderObjects(values);
    assert.deepEqual(volumeOwners(objects, "openshell-client"), [
      "openclaw-enterprise-api",
      "openclaw-enterprise-worker",
    ]);
    assert.deepEqual(volumeOwners(objects, "openshell-operator"), [
      "openclaw-enterprise-api",
      "openclaw-enterprise-worker",
    ]);
    for (const component of ["api", "worker"]) {
      const pod = findResource(objects, "Deployment", `openclaw-enterprise-${component}`).spec
        .template.spec;
      const client = pod.volumes.find(({ name }) => name === "openshell-client");
      assert.equal(client.secret.secretName, "dedicated-openshell-admin");
      assert.deepEqual(client.secret.items.map(({ key }) => key).sort(), [
        "ca.crt",
        "tls.crt",
        "tls.key",
      ]);
      const containers = [...(pod.initContainers ?? []), ...pod.containers];
      const mountsFor = (volumeName) =>
        containers.flatMap((container) =>
          (container.volumeMounts ?? [])
            .filter(({ name }) => name === volumeName)
            .map((mount) => ({ container: container.name, ...mount })),
        );
      assert.deepEqual(mountsFor("openshell-client"), [
        {
          container: component,
          name: "openshell-client",
          mountPath: "/etc/openclaw/openshell",
          readOnly: true,
        },
      ]);
      const operator = pod.volumes.find(({ name }) => name === "openshell-operator");
      assert.deepEqual(operator.secret, {
        secretName: "dedicated-openshell-operator",
        defaultMode: 0o440,
        items: [
          { key: "tls.crt", path: "tls.crt" },
          { key: "tls.key", path: "tls.key" },
        ],
      });
      assert.deepEqual(mountsFor("openshell-operator"), [
        {
          container: component,
          name: "openshell-operator",
          mountPath: "/etc/openclaw/openshell-operator",
          readOnly: true,
        },
      ]);
      assert.equal(
        containers
          .find(({ name }) => name === component)
          .env.find(({ name }) => name === "OCC_CHART_OPENSHELL_OPERATOR_DIR")?.value,
        "/etc/openclaw/openshell-operator",
      );
    }
    // Embedded model delivery reads the Provider in the Worker. The API must still
    // validate the same Backend paths without receiving the operator key.
    const workerOnly = await renderObjects({
      ...values,
      "backend.openshell.operatorWorkerOnly": true,
    });
    assert.deepEqual(volumeOwners(workerOnly, "openshell-operator"), [
      "openclaw-enterprise-worker",
    ]);
    for (const component of ["api", "worker"]) {
      const pod = findResource(workerOnly, "Deployment", `openclaw-enterprise-${component}`).spec
        .template.spec;
      const container = [...(pod.initContainers ?? []), ...pod.containers].find(
        ({ name }) => name === component,
      );
      const env = (key) => container.env.find(({ name }) => name === key)?.value;
      assert.equal(env("OCC_CHART_OPENSHELL_OPERATOR_DIR"), "/etc/openclaw/openshell-operator");
      assert.equal(
        env("OCC_CHART_OPENSHELL_OPERATOR_MOUNTED"),
        component === "api" ? "false" : undefined,
      );
      assert.equal(
        container.volumeMounts.some(({ name }) => name === "openshell-operator"),
        component === "worker",
      );
    }
    await assert.rejects(
      render({ "backend.openshell.operatorWorkerOnly": true }),
      /operatorWorkerOnly requires backend.openshell.operatorSecretName/,
    );
    await assert.rejects(
      render(values, { strings: { "backend.openshell.operatorWorkerOnly": "false" } }),
      /operatorWorkerOnly must be a boolean/,
    );
    // A typo must not silently share the Worker key with the API.
    await assert.rejects(
      render({ ...values, "backend.openshell.operatorWorkerOnlyy": true }),
      /Unknown backend.openshell setting/,
    );
    await assert.rejects(
      render({ ...values, "backend.openshell.operatorSecretName": "dedicated-openshell-admin" }),
      /backend.openshell.operatorSecretName must name a dedicated Secret.*backend.openshell.clientSecretName/,
    );
  },
);

test(
  "a preprovisioned Namespace gets named read access and no initialization Job",
  tooling,
  async () => {
    const sealed = await renderObjects({
      ...gatewayRoutingValues,
      "preprovisionedNamespace.namespaceId": "ns_fixture",
      "preprovisionedNamespace.uid": "11111111-2222-3333-4444-555555555555",
    });
    const namespaceRules = sealed.flatMap(({ kind, rules }) =>
      kind === "ClusterRole" ? rules.filter((rule) => rule.resources?.includes("namespaces")) : [],
    );
    assert.equal(namespaceRules.length, 2, "named namespace access for API and worker");
    for (const rule of namespaceRules) {
      assert.deepEqual(rule.verbs, ["get"]);
      assert.equal(rule.resourceNames.length, 1);
    }
    assert.ok(!sealed.some(({ kind }) => kind === "Job"), "do not bootstrap a sealed installation");
  },
);

test("Helm limits Worker Namespace writes to the selected tenant", tooling, async () => {
  const tenant = "oce-0123456789abcde";
  const workerRules = async (overrides, options) =>
    (await renderObjects(overrides, options)).find(
      ({ kind, metadata }) =>
        kind === "ClusterRole" && metadata.name.endsWith("-openclaw-namespace-worker"),
    ).rules;
  // An upgrade must render the same limit, or Helm restores cluster-wide writes.
  for (const isUpgrade of [false, true]) {
    assert.deepEqual(
      await workerRules({ "namespaceWorker.tenantNamespace": tenant }, { isUpgrade }),
      [
        { apiGroups: [""], resources: ["namespaces"], verbs: ["get", "list"] },
        {
          apiGroups: [""],
          resources: ["namespaces"],
          resourceNames: [tenant],
          verbs: ["patch", "delete"],
        },
        { nonResourceURLs: ["/version"], verbs: ["get"] },
      ],
    );
  }
  assert.deepEqual((await workerRules())[0].verbs, ["get", "list", "create", "patch", "delete"]);
  // A name outside the OCE tenant format could grant writes to a platform Namespace.
  for (const name of ["kube-system", "oce-0123456789ABCDE", "oce-0123456789abcdef"]) {
    await assert.rejects(render({ "namespaceWorker.tenantNamespace": name }), /tenantNamespace/);
  }
  // Neither mode leaves a tenant Namespace for this role to write: a preprovisioned
  // Namespace is read-only, and an execution cluster holds the tenants while this
  // role creates gateway Namespaces that the tenant name can never match.
  for (const mode of [
    {
      ...gatewayRoutingValues,
      "preprovisionedNamespace.namespaceId": "ns_fixture",
      "preprovisionedNamespace.uid": "11111111-2222-3333-4444-555555555555",
    },
    executionClusterValues,
  ]) {
    await assert.rejects(
      render({ ...mode, "namespaceWorker.tenantNamespace": tenant }),
      /namespaceWorker.tenantNamespace requires a single-cluster installation without preprovisionedNamespace/,
    );
  }
});

test("the repository registry mounts independently from broker custody", tooling, async () => {
  const registry = "repository-registry-v1";
  const selected = { "repositoryCredentials.registryConfigMapName": registry };
  for (const isUpgrade of [false, true]) {
    const objects = await renderObjects(selected, { isUpgrade });
    const readers = [];
    for (const { spec } of objects.filter(({ kind }) => ["Deployment", "Job"].includes(kind))) {
      const pod = spec.template.spec;
      for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
        const mounts = (container.volumeMounts ?? []).filter(({ name }) =>
          name.includes("repository"),
        );
        if (mounts.length === 0) {
          continue;
        }
        assert.deepEqual(mounts, [
          {
            name: "repository-registry",
            mountPath: "/etc/openclaw/repository-registry",
            readOnly: true,
          },
        ]);
        const volume = pod.volumes.find(({ name }) => name === "repository-registry");
        assert.equal(volume.configMap.name, registry);
        readers.push(container.name);
      }
    }
    assert.deepEqual(readers.sort(), ["api", "installation-check", "worker"]);
    assert.ok(!objects.some(({ kind, metadata }) => kind === "Service" && metadata.name === "git"));
  }
});

test("the production chart refuses retired credential delivery settings", tooling, async () => {
  for (const [override, diagnostic] of [
    [{ "egressAuthority.enabled": "false" }, /egressAuthority and openshellGit are retired/],
    [{ "openshellGit.enabled": "true" }, /egressAuthority and openshellGit are retired/],
    [
      { "repositoryCredentials.delivery": "credential-proxy" },
      /repositoryCredentials.delivery is retired/,
    ],
  ]) {
    await assert.rejects(render(override, { isUpgrade: true }), diagnostic);
  }
});

test(
  "gateway routing service type is limited to the EnvoyProxy service types",
  tooling,
  checkGatewayServiceTypes,
);

test("OpenShell Envoy cleanup reports rejected deletes and continues remaining cleanup", async (t) => {
  const directory = await temporaryDirectory(t, "envoy-cleanup-");
  const certificate = await selfSigned(directory);
  await withEnvironment(
    {
      OCC_TEST_GATEWAY_CA_CERT_PATH: certificate.certPath,
      OCC_TEST_GATEWAY_CA_KEY_PATH: certificate.keyPath,
    },
    async () => {
      for (const refused of ["gatewayclass", "networkpolicy"]) {
        const attempted = [];
        const testContext = new RecordingContext();
        // The plugin fixture registers its aggregate first on the raw context.
        testContext.after(async () => {
          attempted.push("fixture aggregate");
        });
        // Run the real plan and its Helm rendering. Only cluster I/O is substituted;
        // the regression concerns the actual registered cleanup's rejected command.
        await createEnvoyWorkspaceGatewayPlan(
          testContext,
          { platformNamespace: "cleanup-fixture" },
          {
            applyManifest: async () => {},
            waitFor: async (_description, read) => {
              assert.ok(await read());
            },
            resource: async (kind) => {
              if (kind === "secret") {
                return { data: { "tls.crt": certificate.cert } };
              }
              return {
                status: {
                  conditions: ["Ready", "Accepted", "Programmed"].map((type) => ({
                    type,
                    status: "True",
                  })),
                  listeners: [
                    { name: "https", conditions: [{ type: "Accepted", status: "True" }] },
                  ],
                },
              };
            },
            kubectl: async (...args) => {
              if (args[0] === "get") {
                return JSON.stringify({ items: [{ spec: { podCIDR: "10.42.0.0/24" } }] });
              }
              attempted.push(args);
              if (args[1] === refused) {
                throw new Error("fixture delete rejected");
              }
              return "";
            },
          },
        );
        // Another helper receiving this raw context shares the Envoy cleanup group.
        withBoundedTeardown(testContext).after(() => attempted.push("relay cleanup"));
        await assert.rejects(async () => {
          for (const hook of testContext.hooks) {
            await hook();
          }
        }, /fixture delete rejected/);
        // The raw aggregate runs first. The shared group then runs in reverse registration order,
        // deleting the external policy while the release Namespace owns its own policy.
        assert.deepEqual(attempted, [
          "fixture aggregate",
          "relay cleanup",
          [
            "delete",
            "networkpolicy",
            "oce-workspace-files-e276c4f1bbb5-envoy-dataplane",
            "--namespace",
            process.env.OCC_TEST_ENVOY_GATEWAY_NAMESPACE ?? "envoy-gateway-system",
            "--ignore-not-found=true",
          ],
          [
            "delete",
            "gatewayclass",
            "oce-workspace-files-e8b6103c0fcb",
            "--ignore-not-found=true",
            "--wait=false",
          ],
        ]);
      }
    },
  );
});
