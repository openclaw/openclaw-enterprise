import assert from "node:assert/strict";
import {
  cp,
  mkdtemp,
  chmod,
  mkdir,
  rename,
  rm,
  symlink,
  writeFile,
  readFile,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";

import {
  ARCHIVE_SEGMENT_BYTES,
  ARCHIVE_SEGMENT_ROWS,
  archiveSegmentKey,
  createArchiveReader,
  createArchiveWriter,
  decodeArchiveSegment,
  type ArchiveRecord,
} from "../../packages/occ/src/index.ts";
import {
  archiveRowsJson,
  encodeArchiveSegment,
} from "../../packages/occ/src/state/audit-archive-segment.ts";
import { prepareArchiveVolume } from "../../apps/controller/src/audit-archive/volume.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  fetchArchiveStatus,
  startArchiveService,
} from "../../apps/controller/src/audit-archive/service.ts";
import { ArchiveCapacitySamples } from "../../apps/controller/src/audit-archive/status.ts";
import { cpuScaledImageTimeoutMs } from "../helpers/image-smoke-timeout.ts";
import {
  parseProductionChart,
  renderProductionChart,
  productionValues,
} from "../helpers/production-chart.ts";
import { loadYaml } from "../helpers/kubernetes-yaml.ts";

function port(server: Server): number {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}
function close(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}
type Volume = {
  name: string;
  persistentVolumeClaim?: { claimName: string };
  secret?: { secretName: string; optional?: boolean };
};
type Container = {
  name: string;
  command?: string[];
  args?: string[];
  ports?: { name: string; containerPort: number }[];
  readinessProbe?: { tcpSocket?: { port: string } };
  volumeMounts: { name: string; readOnly: boolean }[];
  env: { name: string; value?: string; valueFrom?: unknown }[];
};
type Resource = {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    annotations?: Record<string, string>;
    labels?: Record<string, string>;
    deletionTimestamp?: string;
  };
  data?: Record<string, string>;
  spec: {
    accessModes: string[];
    storageClassName?: string;
    resources: { requests: { storage: string } };
    replicas: number;
    serviceName: string;
    selector: Record<string, unknown>;
    clusterIP?: string;
    type?: string;
    updateStrategy: { type: string };
    volumeClaimTemplates?: Resource[];
    persistentVolumeClaimRetentionPolicy?: { whenScaled: string; whenDeleted: string };
    template: {
      metadata: { labels: Record<string, string> };
      spec: {
        affinity?: unknown;
        containers: Container[];
        volumes: Volume[];
        restartPolicy: string;
        automountServiceAccountToken: boolean;
        securityContext: Record<string, unknown>;
      };
    };
    ingress: { from: { podSelector: { matchLabels: Record<string, string> } }[] }[];
    podSelector: { matchLabels?: Record<string, string>; matchExpressions: { values: string[] }[] };
    egress: object[];
  };
};
async function chart(values = {}, isUpgrade = false): Promise<Resource[]> {
  return (
    await parseProductionChart((await renderProductionChart(values, { isUpgrade })).stdout)
  ).filter(Boolean) as Resource[];
}
test("archive credential provisioning renders identically before installation and contains no credential", async () => {
  const off = await chart({ "auditArchive.enabled": false });
  assert.ok(!named(off, "Secret", "openclaw-enterprise-audit-archive-read"));
  const offApi = named(off, "Deployment", "openclaw-enterprise-api")!.spec.template.spec;
  assert.ok(!offApi.volumes.some((v) => v.name === "audit-archive-credential"));
  assert.ok(
    !offApi.containers[0]!.env.some((e) => e.name.startsWith("OCC_AUDIT_ARCHIVE_READ_CREDENTIAL")),
  );
  const first = await chart({ "auditArchive.enabled": true });
  const second = await chart({ "auditArchive.enabled": true }, true);
  const credentialResources = (resources: Resource[]) =>
    resources.filter(
      (resource) => resource.metadata.name === "openclaw-enterprise-audit-archive-credential",
    );
  assert.deepEqual(credentialResources(first), credentialResources(second));
  const role = named(first, "Role", "openclaw-enterprise-audit-archive-credential") as Resource & {
    rules: unknown[];
  };
  assert.deepEqual(role.rules, [
    {
      apiGroups: [""],
      resources: ["secrets"],
      resourceNames: ["openclaw-enterprise-audit-archive-read"],
      verbs: ["get", "patch"],
    },
  ]);
  assert.equal(named(first, "Job", "openclaw-enterprise-audit-archive-credential"), undefined);
  assert.ok(named(first, "CronJob", "openclaw-enterprise-audit-archive-credential"));
  const secret = named(first, "Secret", "openclaw-enterprise-audit-archive-read");
  assert.ok(secret && !("data" in secret) && !("stringData" in secret));
  const api = named(first, "Deployment", "openclaw-enterprise-api")!;
  const apiCredential = api.spec.template.spec.volumes.find(
    (volume) => volume.name === "audit-archive-credential",
  );
  assert.equal(apiCredential?.secret?.optional, true);
  assert.equal(
    api.spec.template.spec.containers[0]!.env.some(
      (entry) => entry.name === "OCC_AUDIT_ARCHIVE_READ_CREDENTIAL",
    ),
    false,
  );
  const deployment = named(first, "StatefulSet", archiveName);
  assert.ok(
    deployment?.spec.template.spec.containers
      .find((container) => container.name === "reader")
      ?.env.some((entry) => entry.name === "OCC_AUDIT_ARCHIVE_READ_CREDENTIAL_FILE" && entry.value),
  );
  assert.equal(
    deployment?.spec.template.spec.volumes.find(
      (volume) => volume.name === "audit-archive-credential",
    )?.secret?.optional,
    true,
  );
});
function named(resources: Resource[], kind: string, name: string): Resource | undefined {
  return resources.find((resource) => resource.kind === kind && resource.metadata.name === name);
}

async function upgradeWithLookup(
  records: Resource[],
  overrides: Record<string, string | boolean> = {},
  isUpgrade = true,
): Promise<Resource[]> {
  const directory = await mkdtemp(join(tmpdir(), "oce-helm-lookup-"));
  const server = createServer((request, reply) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const namespaced = "/api/v1/namespaces/openclaw-system";
    const discovery: Record<string, [string, string][]> = {
      "/api/v1": [
        ["configmaps", "ConfigMap"],
        ["services", "Service"],
        ["persistentvolumeclaims", "PersistentVolumeClaim"],
      ],
      "/apis/apps/v1": [["statefulsets", "StatefulSet"]],
      "/apis/batch/v1": [["jobs", "Job"]],
    };
    const value: unknown =
      path in discovery
        ? {
            kind: "APIResourceList",
            groupVersion: path.replace(/^\/apis?\//u, ""),
            resources: discovery[path]!.map(([name, kind]) => ({
              name,
              singularName: name.slice(0, -1),
              namespaced: true,
              kind,
              verbs: ["get"],
            })),
          }
        : {
            ...Object.fromEntries(
              records.map((record) => {
                const prefix =
                  record.kind === "StatefulSet"
                    ? "/apis/apps/v1/namespaces/openclaw-system"
                    : namespaced;
                return [`${prefix}/${record.kind.toLowerCase()}s/${record.metadata.name}`, record];
              }),
            ),
          }[path];
    if (!value) {
      reply.writeHead(404).end();
      return;
    }
    reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = join(directory, "kubeconfig");
    await writeFile(
      config,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        clusters: [{ name: "local", cluster: { server: `http://127.0.0.1:${port(server)}` } }],
        contexts: [{ name: "local", context: { cluster: "local", user: "local" } }],
        "current-context": "local",
        users: [{ name: "local", user: {} }],
      }),
    );
    const args = [
      "template",
      "oce",
      "deploy/helm/openclaw-enterprise",
      "--namespace",
      "openclaw-system",
      ...(isUpgrade ? ["--is-upgrade"] : []),
      "--dry-run=server",
      "--kubeconfig",
      config,
      ...Object.entries({ ...productionValues, ...overrides }).flatMap(([key, value]) => [
        "--set",
        `${key}=${value}`,
      ]),
    ];
    const result = await promisify(execFile)(process.env.OCC_HELM_BIN ?? "helm", args, {
      maxBuffer: 2_000_000,
    });
    return (await parseProductionChart(result.stdout)).filter(Boolean) as Resource[];
  } finally {
    await close(server);
    await rm(directory, { recursive: true, force: true });
  }
}

const archiveName = "openclaw-enterprise-audit-archive";
const claimName = `archive-${archiveName}-0`;
const enabled = { "auditArchive.enabled": true };

test("archive storage is opt-in on new installations and upgrades", async () => {
  for (const upgrade of [false, true]) {
    for (const settings of [{}, { "auditArchive.enabled": false }]) {
      const resources = await chart(settings, upgrade);
      assert.deepEqual(
        resources.filter((r) => r.metadata.name.includes("audit-archive")),
        [],
      );
      assert.doesNotMatch(JSON.stringify(resources), /OCC_CHART_AUDIT_ARCHIVE/);
    }
    const selected = await chart(enabled, upgrade);
    const workload = named(selected, "StatefulSet", archiveName);
    assert.equal(workload?.spec.replicas, 1);
    assert.equal(
      selected.some((r) => r.kind === "PersistentVolumeClaim"),
      false,
    );
    assert.equal(
      selected.some((r) => r.kind === "Job" && r.metadata.name.includes("audit-archive")),
      false,
    );
  }
});

test("archive chart isolates the retained claim and separates writer and reader mounts", async () => {
  const resources = await chart(enabled);
  const archive = named(resources, "StatefulSet", archiveName)!;
  const governingService = named(resources, "Service", archive.spec.serviceName)!;
  assert.equal(governingService.spec.clusterIP, "None");
  const status = named(resources, "Service", archiveName)!;
  assert.equal(status.spec.type, "ClusterIP");
  assert.equal(status.spec.clusterIP, undefined);
  assert.equal(archive.spec.updateStrategy.type, "RollingUpdate");
  assert.equal(archive.spec.template.spec.restartPolicy, "Always");
  assert.equal(archive.spec.template.spec.automountServiceAccountToken, false);
  assert.equal(archive.spec.template.spec.securityContext.fsGroup, 1000);
  assert.equal(archive.spec.template.spec.securityContext.runAsNonRoot, true);
  assert.deepEqual(archive.spec.persistentVolumeClaimRetentionPolicy, {
    whenDeleted: "Retain",
    whenScaled: "Retain",
  });
  assert.equal(archive.spec.volumeClaimTemplates?.length, 1);
  const claim = archive.spec.volumeClaimTemplates![0]!;
  assert.equal(claim.metadata.name, "archive");
  assert.equal(archive.metadata.annotations?.["openclaw.dev/archive-claim"], claimName);
  assert.deepEqual(claim.spec.accessModes, ["ReadWriteOnce"]);
  assert.equal(claim.spec.resources.requests.storage, "10Gi");
  assert.equal("storageClassName" in claim.spec, false);
  assert.equal(archive.metadata.annotations?.["helm.sh/hook"], undefined);
  const containers = archive.spec.template.spec.containers;
  assert.deepEqual(
    containers.map((container: Container) => [
      container.name,
      container.volumeMounts.find((mount) => mount.name === "archive")!.readOnly,
    ]),
    [
      ["writer", false],
      ["reader", true],
    ],
  );
  assert.deepEqual(containers[0]!.command, ["/bin/sh"]);
  assert.deepEqual(containers[0]!.args, ["apps/controller/src/archive-writer-lock.sh"]);
  // Wait for the reader to listen without making readiness perform a disk write.
  const reader = containers[1]!;
  const probePort = reader.readinessProbe?.tcpSocket?.port;
  assert.equal(reader.ports?.find((p) => p.name === probePort)?.containerPort, 8080);
  assert.equal(claim.metadata.annotations?.["openclaw.dev/archive-location-id"], "primary");
  for (const component of ["api", "worker"]) {
    const pod = named(resources, "Deployment", `openclaw-enterprise-${component}`)!.spec.template
      .spec;
    assert.equal(
      pod.volumes.some(
        (volume: Volume) =>
          volume.persistentVolumeClaim?.claimName === claimName || volume.name === "archive",
      ),
      false,
    );
  }
  const egress = named(
    resources,
    "NetworkPolicy",
    "openclaw-enterprise-control-plane-egress",
  )!.spec;
  assert.ok(egress.podSelector.matchExpressions[0]!.values.includes("api"));
  assert.deepEqual(egress.egress, [{}]);
  assert.equal(
    named(resources, "NetworkPolicy", "openclaw-enterprise-audit-archive-ingress")!.spec.ingress[0]!
      .from[0]!.podSelector.matchLabels["app.kubernetes.io/component"],
    "api",
  );
});

function managedClaim(set: Resource): Resource {
  const claim = structuredClone(set.spec.volumeClaimTemplates![0]!);
  claim.kind = "PersistentVolumeClaim";
  claim.apiVersion = "v1";
  claim.metadata.name = claimName;
  return claim;
}

test("enabled upgrades, re-enablement and reinstall keep the same disk and reject identity drift", async () => {
  const settings = {
    ...enabled,
    "auditArchive.size": "1024Mi",
    "auditArchive.locationId": "west",
    "auditArchive.storageClass": "private",
  };
  const original = named(await chart(settings), "StatefulSet", archiveName)!;
  const claim = managedClaim(original);
  claim.spec.resources.requests.storage = "1Gi";
  const offline = named(await chart(settings, true), "StatefulSet", archiveName);
  assert.deepEqual(offline, original);
  for (const [active, upgrade] of [
    [true, true],
    [false, true],
    [false, false],
  ] as const) {
    const records = active ? [original, claim] : [claim];
    const actual = await upgradeWithLookup(records, settings, upgrade);
    assert.deepEqual(named(actual, "StatefulSet", archiveName), original);
    for (const change of [
      { "auditArchive.size": "2Gi" },
      { "auditArchive.locationId": "primary" },
      { "auditArchive.storageClass": "different" },
      { "auditArchive.existingClaim": "other" },
      { "auditArchive.existingClaim": claimName },
    ]) {
      await assert.rejects(
        upgradeWithLookup(records, { ...settings, ...change }, upgrade),
        /archive claim|archive.locationId|existingClaim|archive.storageClass/i,
      );
    }
  }
  for (const change of [
    (pvc: Resource) => {
      pvc.metadata.labels!["app.kubernetes.io/instance"] = "foreign";
    },
    (pvc: Resource) => {
      delete pvc.metadata.annotations!["openclaw.dev/archive-location-id"];
    },
    (pvc: Resource) => {
      pvc.metadata.deletionTimestamp = "2026-01-01T00:00:00Z";
    },
    (pvc: Resource) => {
      pvc.spec.accessModes = ["ReadWriteMany"];
    },
  ]) {
    const other = structuredClone(claim);
    change(other);
    await assert.rejects(upgradeWithLookup([other], settings), /retained archive claim/);
  }
  await assert.rejects(upgradeWithLookup([original], settings), /active archive claim is missing/);
  const classless = { ...enabled, "auditArchive.storageClass": "-" };
  const noClass = named(await chart(classless), "StatefulSet", archiveName)!;
  assert.equal(managedClaim(noClass).spec.storageClassName, "");
  await upgradeWithLookup([managedClaim(noClass)], classless);
  const assigned = managedClaim(named(await chart(enabled), "StatefulSet", archiveName)!);
  assigned.spec.storageClassName = "standard";
  assert.deepEqual(
    named(await upgradeWithLookup([assigned], enabled), "StatefulSet", archiveName),
    named(await chart(enabled), "StatefulSet", archiveName),
  );
  await assert.rejects(upgradeWithLookup([assigned], classless), /storageClass/);
});

test("expanding the archive PVC leaves the original claim template usable", async () => {
  for (const size of ["10Gi", "1e9"]) {
    const settings = { ...enabled, "auditArchive.size": size };
    const set = named(await chart(settings), "StatefulSet", archiveName)!;
    const claim = managedClaim(set);
    claim.spec.resources.requests.storage = "20Gi";
    // The same values must work on upgrade and when reattaching the retained claim.
    for (const records of [[set, claim], [claim]]) {
      const resources = await upgradeWithLookup(records, settings);
      assert.deepEqual(named(resources, "StatefulSet", archiveName), set);
    }
    await assert.rejects(
      upgradeWithLookup([set, claim], { ...enabled, "auditArchive.size": "20Gi" }),
      /immutable archive claim template/,
    );
  }
});

test("active and retained archive sizes accept equivalent quantities without rounding", async () => {
  for (const [requested, stored] of [
    [".5Gi", "512Mi"],
    ["+.5Gi", "512Mi"],
    ["1.Gi", "1Gi"],
    ["1.5Gi", "1536Mi"],
    // Kubernetes stores fractional bytes as a decimal quantity.
    ["1.1Gi", "1181116006400m"],
  ] as const) {
    const configured = { ...enabled, "auditArchive.size": requested };
    const set = named(
      await chart({ ...enabled, "auditArchive.size": stored }),
      "StatefulSet",
      archiveName,
    )!;
    const claim = managedClaim(set);
    for (const records of [[set, claim], [claim]]) {
      const rendered = named(
        await upgradeWithLookup(records, configured),
        "StatefulSet",
        archiveName,
      )!;
      assert.equal(managedClaim(rendered).spec.resources.requests.storage, requested);
    }
  }
  const claim = managedClaim(named(await chart(enabled), "StatefulSet", archiveName)!);
  claim.spec.resources.requests.storage = "9007199254740992";
  await assert.rejects(
    upgradeWithLookup([claim], { ...enabled, "auditArchive.size": "9007199254740993" }),
    /retained archive claim must request at least/,
  );
});

test("active claim templates distinguish default, classless and explicit StorageClass selections", async () => {
  for (const [configured, changed] of [
    ["", "standard"],
    ["standard", ""],
    ["-", ""],
  ] as const) {
    const settings = { ...enabled, "auditArchive.storageClass": configured };
    const set = named(await chart(settings), "StatefulSet", archiveName)!;
    const claim = managedClaim(set);
    if (!configured) {
      claim.spec.storageClassName = "standard";
    }
    await upgradeWithLookup([set, claim], settings);
    await assert.rejects(
      upgradeWithLookup([set, claim], { ...enabled, "auditArchive.storageClass": changed }),
      /immutable archive claim template/,
    );
  }
});

test("an operator claim stays mounted across upgrades and cannot be swapped", async () => {
  const selected = {
    ...enabled,
    "auditArchive.existingClaim": "operator-archive",
    "auditArchive.locationId": "west",
  };
  const set = named(await chart(selected), "StatefulSet", archiveName)!;
  assert.equal(set.spec.volumeClaimTemplates, undefined);
  assert.equal(
    set.spec.template.spec.volumes[0]?.persistentVolumeClaim?.claimName,
    "operator-archive",
  );
  assert.deepEqual(
    named(await upgradeWithLookup([set], selected), "StatefulSet", archiveName),
    set,
  );
  await assert.rejects(upgradeWithLookup([set], enabled), /preserve the active archive claim/);
  await assert.rejects(
    upgradeWithLookup([set], { ...selected, "auditArchive.existingClaim": "other" }),
    /preserve the active archive claim/,
  );
});

test("archive configuration rejects ambiguous enablement and malformed storage inputs", async () => {
  await assert.rejects(
    renderProductionChart({ "auditArchive.enabled": "auto" }),
    /must be a boolean/,
  );
  await assert.rejects(
    renderProductionChart({ ...enabled, "auditArchive.locationId": "../escape" }),
    /locationId/,
  );
  for (const size of ["0Gi", "00Gi", ".0Gi", "0e2"]) {
    await assert.rejects(
      renderProductionChart({ ...enabled, "auditArchive.size": size }),
      /positive/,
    );
  }
  await assert.rejects(
    renderProductionChart({ ...enabled, "auditArchive.existingClaim": "bad/name" }),
    /existingClaim/,
  );
});

test("Argo bootstrap and verify opt-in renders stay within the supplied AppProject", async () => {
  const project = asRecord(
    loadYaml(await readFile("deploy/examples/argocd/occ/project.yaml", "utf8")),
  )!;
  const spec = asRecord(project.spec)!;
  const allowed = [
    ...(spec.namespaceResourceWhitelist as { group: string; kind: string }[]),
    ...(spec.clusterResourceWhitelist as { group: string; kind: string }[]),
  ];
  for (const phase of ["bootstrap", "verify"]) {
    const values = {
      "installation.argoCD.phase": phase,
      "installation.argoCD.installationId":
        phase === "verify" ? "ins_11111111-1111-4111-8111-111111111111" : "",
      ...(phase === "bootstrap" ? { "worker.replicaCount": 0 } : {}),
    };
    const resources = await chart(values);
    assert.ok(
      !resources.some((resource) => resource.metadata.name === "openclaw-enterprise-audit-archive"),
    );
    const optedIn = await chart({ ...values, ...enabled });
    assert.ok(named(optedIn, "StatefulSet", archiveName));
    await assert.rejects(
      chart({ ...values, ...enabled, "auditArchive.publication.enabled": true }),
      /publication needs Helm upgrade checks/,
    );
    for (const resource of [...resources, ...optedIn]) {
      const group = resource.apiVersion.includes("/") ? resource.apiVersion.split("/")[0] : "";
      assert.ok(
        allowed.some((rule) => rule.group === group && rule.kind === resource.kind),
        `AppProject does not permit ${group}/${resource.kind}`,
      );
    }
  }
});

test("reusing values from a chart without archive settings keeps the archive opt-in", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp("deploy/helm/openclaw-enterprise", directory, { recursive: true });
  await promisify(execFile)("yq", ["-i", "del(.auditArchive)", join(directory, "values.yaml")]);
  const options = { isUpgrade: true, chartDirectory: directory };
  const disabled = await renderProductionChart({}, options);
  const defaults = (await parseProductionChart(disabled.stdout)).filter(Boolean) as Resource[];
  assert.equal(named(defaults, "StatefulSet", archiveName), undefined);
  const rendered = await renderProductionChart({ "auditArchive.enabled": true }, options);
  const resources = (await parseProductionChart(rendered.stdout)).filter(Boolean) as Resource[];
  const claim = managedClaim(named(resources, "StatefulSet", archiveName)!);
  assert.equal(claim.metadata.annotations?.["openclaw.dev/archive-location-id"], "primary");
  assert.equal(claim.spec.resources.requests.storage, "10Gi");
  assert.doesNotMatch(JSON.stringify(resources), /OCC_AUDIT_ARCHIVE_DATABASE_URL/);
  const optedIn = await renderProductionChart(
    { ...enabled, "auditArchive.publication.enabled": true },
    { isUpgrade: true, chartDirectory: directory },
  );
  const selected = (await parseProductionChart(optedIn.stdout)).filter(Boolean) as Resource[];
  const selectedWriter = named(selected, "StatefulSet", archiveName)!.spec.template.spec
    .containers[0]!;
  assert.equal(
    selectedWriter.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_MINIMUM_AGE_SECONDS")?.value,
    "604800",
  );
});

test("archive publication isolates database access and coordinates reader status with the locked writer", async () => {
  const disabled = await chart(enabled);
  const storage = named(disabled, "StatefulSet", archiveName)!;
  const defaultPod = storage.spec.template.spec;
  assert.equal(
    defaultPod.containers.some((c) =>
      c.env.some((e) => ["OCC_DATABASE_URL", "OCC_AUDIT_ARCHIVE_DATABASE_URL"].includes(e.name)),
    ),
    false,
  );
  assert.equal(
    named(disabled, "NetworkPolicy", "openclaw-enterprise-audit-archive-database"),
    undefined,
  );
  const published = await chart({
    ...enabled,
    "auditArchive.publication.enabled": true,
    "auditArchive.publication.minimumAgeSeconds": 3600,
    "auditArchive.publication.pressurePercent": 90,
  });
  const writerSet = named(published, "StatefulSet", archiveName)!;
  const readerWorkload = named(published, "Deployment", `${archiveName}-reader`)!;
  assert.equal(
    readerWorkload.spec.template.spec.volumes.find((v) => v.name === "audit-archive-credential")
      ?.secret?.optional,
    true,
  );
  assert.ok(
    !writerSet.spec.template.spec.volumes?.some((v) => v.name === "audit-archive-credential"),
  );
  assert.ok(
    !writerSet.spec.template.spec.containers[0]!.env.some(
      (e) => e.name === "OCC_AUDIT_ARCHIVE_READ_CREDENTIAL_FILE",
    ),
  );
  assert.deepEqual(writerSet.spec.selector, storage.spec.selector);
  assert.deepEqual(writerSet.spec.volumeClaimTemplates, storage.spec.volumeClaimTemplates);
  assert.equal(writerSet.metadata.annotations?.["openclaw.dev/archive-publication"], "true");
  assert.equal(writerSet.spec.template.metadata.labels["openclaw.dev/archive-role"], "writer");
  assert.equal(readerWorkload.spec.template.metadata.labels["openclaw.dev/archive-role"], "reader");
  assert.equal(
    readerWorkload.spec.template.spec.volumes[0]?.persistentVolumeClaim?.claimName,
    claimName,
  );
  assert.equal(
    named(published, "Service", archiveName)!.spec.selector["app.kubernetes.io/component"],
    readerWorkload.spec.template.metadata.labels["app.kubernetes.io/component"],
  );
  const [writer] = writerSet.spec.template.spec.containers;
  const [reader] = readerWorkload.spec.template.spec.containers;
  assert.equal(writerSet.spec.template.spec.containers.length, 1);
  assert.equal(readerWorkload.spec.template.spec.containers.length, 1);
  const probePort = reader!.readinessProbe?.tcpSocket?.port;
  assert.equal(reader!.ports?.find((p) => p.name === probePort)?.containerPort, 8080);
  assert.equal(
    writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_OWNER")?.value,
    `openclaw-system/oce/${claimName}`,
  );
  assert.equal(
    writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_MINIMUM_AGE_SECONDS")?.value,
    "3600",
  );
  assert.equal(
    writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_PRESSURE_PERCENT")?.value,
    "90",
  );
  assert.deepEqual(writer!.args, ["apps/controller/src/archive-writer-lock.sh"]);
  assert.equal(writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_PUBLISH")?.value, "true");
  assert.deepEqual(
    writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_DATABASE_URL")?.valueFrom,
    { secretKeyRef: { name: "occ-audit-archive-database", key: "writer-url" } },
  );
  assert.equal(
    writer!.env.some((e) => e.name === "OCC_DATABASE_URL"),
    false,
  );
  assert.equal(
    reader!.env.some((e) =>
      ["OCC_DATABASE_URL", "OCC_AUDIT_ARCHIVE_DATABASE_URL"].includes(e.name),
    ),
    false,
  );
  assert.equal(
    reader!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_REMOTE_WRITER")?.value,
    "true",
  );
  assert.equal(reader!.volumeMounts[0]!.readOnly, true);
  assert.ok(readerWorkload.spec.template.spec.affinity);
  const db = named(published, "NetworkPolicy", "openclaw-enterprise-audit-archive-database")!;
  assert.equal(db.spec.podSelector.matchLabels?.["openclaw.dev/archive-role"], "writer");
  const readerEgress = named(
    published,
    "NetworkPolicy",
    "openclaw-enterprise-audit-archive-reader-egress",
  )!;
  assert.equal(readerEgress.spec.podSelector.matchLabels?.["openclaw.dev/archive-role"], "reader");
  assert.equal(JSON.stringify(readerEgress.spec.egress).includes("10.45.0.12"), false);
  await assert.rejects(
    renderProductionChart({
      ...enabled,
      "auditArchive.publication.enabled": true,
      "auditArchive.publication.databaseSecretName": "occ-database",
    }),
    /dedicated Secret/,
  );
  await assert.rejects(
    renderProductionChart({ ...enabled, "auditArchive.publication.pressurePercent": 101 }),
    /between 1 and 100/,
  );
});

test("publication upgrades preserve the cleanup worker and its original claim when paused", async () => {
  const publication = { ...enabled, "auditArchive.publication.enabled": true };
  await assert.rejects(
    chart({ "auditArchive.publication.enabled": true }),
    /requires auditArchive.enabled/,
  );
  await assert.rejects(
    chart({ ...enabled, "auditArchive.publication.paused": true }),
    /cleanup worker enabled/,
  );
  const storage = named(await chart(enabled), "StatefulSet", archiveName)!;
  const claim = managedClaim(storage);
  const resources = await upgradeWithLookup([storage, claim], publication);
  const set = named(resources, "StatefulSet", archiveName)!;
  const writer = named(resources, "Service", `${archiveName}-writer`)!;
  const reader = named(resources, "Service", archiveName)!;
  for (const records of [[set, claim], [writer]]) {
    await assert.rejects(upgradeWithLookup(records, enabled), /cannot be disabled/);
    await assert.rejects(upgradeWithLookup(records), /cannot be disabled/);
  }
  const uncertain = structuredClone(set);
  uncertain.metadata.annotations!["openclaw.dev/archive-publication"] = "unknown";
  await assert.rejects(upgradeWithLookup([uncertain, claim]), /state is uncertain/);
  const legacy: Resource = {
    ...claim,
    kind: "ConfigMap",
    metadata: { ...claim.metadata, name: archiveName },
    data: { managed: "true", claim: archiveName, locationId: "primary" },
  };
  await assert.rejects(upgradeWithLookup([legacy, writer]), /cannot be disabled/);
  await assert.rejects(
    upgradeWithLookup([{ ...legacy, data: { publicationEnabled: "true" } }]),
    /cannot be disabled/,
  );
  await assert.rejects(
    upgradeWithLookup([{ ...legacy, data: { publicationEnabled: "unknown" } }]),
    /state is uncertain/,
  );
  for (const records of [[legacy], [reader], [legacy, reader]]) {
    await assert.rejects(upgradeWithLookup(records), /state is uncertain/);
  }
  const paused = await upgradeWithLookup([set, claim, writer, reader], {
    ...publication,
    "auditArchive.publication.paused": true,
  });
  const pausedSet = named(paused, "StatefulSet", archiveName)!;
  assert.deepEqual(pausedSet.spec.volumeClaimTemplates, set.spec.volumeClaimTemplates);
  assert.equal(
    pausedSet.spec.template.spec.containers[0]!.env.find(
      (e) => e.name === "OCC_AUDIT_ARCHIVE_PAUSED",
    )?.value,
    "true",
  );
  const selected = await chart({
    ...publication,
    "auditArchive.existingClaim": "operator-archive",
  });
  for (const workload of [
    named(selected, "StatefulSet", archiveName)!,
    named(selected, "Deployment", `${archiveName}-reader`)!,
  ]) {
    assert.equal(
      workload.spec.template.spec.volumes[0]!.persistentVolumeClaim?.claimName,
      "operator-archive",
    );
  }
});

test("coordinated upgrades allow publication and pause without releasing the retained disk", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-transition-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baseline = join(directory, "before.json");
  const candidate = join(directory, "after.json");
  async function validate(before: object, after: object) {
    await writeFile(baseline, JSON.stringify({ auditArchive: before }), { mode: 0o600 });
    await writeFile(candidate, JSON.stringify({ auditArchive: after }), { mode: 0o600 });
    await promisify(execFile)("python3", [
      "scripts/upgrade-helm-state.py",
      "validate-archive-transition",
      directory,
      baseline,
      candidate,
    ]);
  }
  const storage = { enabled: true, locationId: "primary" };
  const publishing = { ...storage, publication: { enabled: true } };
  const paused = { ...storage, publication: { enabled: true, paused: true } };
  await validate(storage, publishing);
  await validate(publishing, paused);
  await validate(paused, publishing);
  await assert.rejects(validate(paused, storage), /retain cleanup/);
  await assert.rejects(validate(publishing, { ...paused, enabled: false }), /enabled storage/);
  await assert.rejects(validate(publishing, { ...paused, locationId: "west" }), /protected/);
  await assert.rejects(validate(storage, { ...publishing, existingClaim: "other" }), /protected/);
});

test("archive storage persists immutable bounded files and refuses unsafe keys and symlinks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oce-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const locations = { primary: dir };
  const writer = createArchiveWriter(locations);
  await writer.writeImmutable(
    "primary",
    "events/batch-42.parquet",
    new TextEncoder().encode("evidence"),
  );
  const reader = createArchiveReader(locations);
  assert.equal("writeImmutable" in reader, false);
  assert.equal(
    new TextDecoder().decode(await reader.read("primary", "events/batch-42.parquet", 100)),
    "evidence",
  );
  await assert.rejects(
    writer.writeImmutable("primary", "events/batch-42.parquet", new Uint8Array()),
    /EEXIST/,
  );
  await assert.rejects(reader.read("primary", "events/batch-42.parquet", 2), /bounded/);
  for (const key of [
    "../secret",
    "/etc/passwd",
    "events//file",
    "events/./file",
    "events/../file",
    "events\\file",
  ]) {
    await assert.rejects(reader.read("primary", key, 100), /relative/);
  }
  await symlink(dir, join(dir, "escape"));
  await assert.rejects(
    reader.read("primary", "escape/events/batch-42.parquet", 100),
    /private directory/,
  );
  await assert.rejects(reader.read("unknown", "file", 100), /Unknown/);
});

test("a writer only initializes an empty volume and reaps its own unpublished scratch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oce-archive-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "system/oce/claim";
  const unknown = join(root, "older.parquet");
  const scratch = join(root, ".oce-archive-write-12345678-1234-1234-1234-123456789abc");
  await writeFile(scratch, "unconfirmed");
  await writeFile(unknown, "retained");
  await assert.rejects(prepareArchiveVolume(root, "primary", owner), /nonempty/);
  assert.equal(await readFile(unknown, "utf8"), "retained");
  assert.equal(await readFile(scratch, "utf8"), "unconfirmed");
  await rm(unknown);
  await prepareArchiveVolume(root, "primary", owner);
  await assert.rejects(readFile(scratch), { code: "ENOENT" });
  await writeFile(scratch, "orphan");
  await writeFile(unknown, "retained");
  const similar = join(root, ".oce-archive-write-user");
  await writeFile(similar, "unrelated");
  await assert.rejects(prepareArchiveVolume(root, "another", owner), /different owner/);
  await assert.rejects(
    prepareArchiveVolume(root, "primary", "other/release/disk"),
    /different owner/,
  );
  assert.equal(await readFile(scratch, "utf8"), "orphan");
  await prepareArchiveVolume(root, "primary", owner);
  await assert.rejects(readFile(scratch), { code: "ENOENT" });
  assert.equal(await readFile(unknown, "utf8"), "retained");
  assert.equal(await readFile(similar, "utf8"), "unrelated");
});

test(
  "an interrupted archive write leaves the final key reusable and readers never see partial bytes",
  { timeout: 15_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "oce-archive-interrupt-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const moduleUrl = new URL(
      "../../packages/occ/src/state/audit-archive-storage.ts",
      import.meta.url,
    ).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs/promises";
         import { syncBuiltinESMExports } from "node:module";
         fs.link = async (source, target) => {
           process.send({source, target});
           await new Promise(() => setInterval(() => {}, 10000));
         };
         syncBuiltinESMExports();
         const {createArchiveWriter} = await import(${JSON.stringify(moduleUrl)});
         await createArchiveWriter({primary:process.argv[1]}).writeImmutable("primary","batch.parquet",Buffer.alloc(4096,7));`,
        directory,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    const exited = once(child, "exit");
    // Pause exactly at the publish syscall. Observing a temporary name alone
    // cannot tell whether the final link has already been created.
    const [message] = await Promise.race([
      once(child, "message"),
      exited.then(() => {
        throw new Error("Writer exited before publication.");
      }),
    ]);
    const publication = asRecord(message);
    assert.equal(publication?.target, join(directory, "batch.parquet"));
    assert.equal(typeof publication?.source, "string");
    assert.deepEqual(await readFile(String(publication?.source)), Buffer.alloc(4096, 7));
    child.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    const reader = createArchiveReader({ primary: directory });
    await assert.rejects(reader.read("primary", "batch.parquet", 1024), { code: "ENOENT" });
    assert.ok((await readdir(directory)).some((name) => name.startsWith(".oce-archive-write-")));
    const writer = createArchiveWriter({ primary: directory });
    const contents = Buffer.alloc(16 * 1024 * 1024, 9);
    let settled = false;
    const writing = writer.writeImmutable("primary", "batch.parquet", contents).finally(() => {
      settled = true;
    });
    while (!settled) {
      try {
        const observed = await reader.read("primary", "batch.parquet", contents.length);
        assert.deepEqual(observed, contents);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }
    await writing;
    assert.deepEqual(await reader.read("primary", "batch.parquet", contents.length), contents);
    await assert.rejects(
      writer.writeImmutable("primary", "batch.parquet", Buffer.from("replacement")),
      { code: "EEXIST" },
    );
  },
);

// Keep filesystem faults local to a child process. Install each fault before
// loading the real writer so its named Node imports see the patched functions.
async function runStorageProbe(t: TestContext, scenario: string) {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = new URL(
    "../../packages/occ/src/state/audit-archive-storage.ts",
    import.meta.url,
  ).href;
  const code = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const directory = process.argv[1];

    function failSyncWhen(shouldFail) {
      const open = fs.promises.open;
      fs.promises.open = async (...args) => {
        const file = await open(...args);
        const sync = file.sync.bind(file);
        file.sync = async () => {
          if (shouldFail(String(args[0]))) {
            throw Object.assign(new Error("injected sync failure"), { code: "EIO" });
          }
          return sync();
        };
        return file;
      };
    }

    async function loadWriter() {
      syncBuiltinESMExports();
      const { createArchiveWriter } = await import(${JSON.stringify(moduleUrl)});
      return createArchiveWriter({ primary: directory });
    }
    ${scenario}
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, directory]);
}

test("immutable publication and retries require file and directory sync", async (t) => {
  await runStorageProbe(
    t,
    `
    let failFile = true;
    let failDirectory = false;
    let constrained = false;
    const statfs = fs.promises.statfs;
    fs.promises.statfs = async (...args) => {
      const stats = await statfs(...args);
      return constrained ? { ...stats, bavail: 1n } : stats;
    };
    failSyncWhen(path =>
      (failFile && path.includes(".oce-archive-write-")) || (failDirectory && path === directory)
    );
    const writer = await loadWriter();
    const write = () => writer.writeImmutable("primary", "batch.parquet", Buffer.from("evidence"));
    await assert.rejects(write(), { code: "EIO" });
    await assert.rejects(writer.read("primary", "batch.parquet", 100), { code: "ENOENT" });

    failFile = false;
    failDirectory = true;
    await assert.rejects(write(), { code: "EIO" });
    await assert.rejects(write(), { code: "EIO" });
    constrained = true;
    await assert.rejects(write(), { code: "EIO" });
    failDirectory = false;
    await assert.rejects(write(), { code: "EEXIST" });
    assert.equal(Buffer.from(await writer.read("primary", "batch.parquet", 100)).toString(), "evidence");
  `,
  );
});

test("archive admission checks both percentage reserves and skips an absent inode table", async (t) => {
  await runStorageProbe(
    t,
    `
    const stats = { bsize: 4096n, blocks: 200000n, bfree: 50000n, bavail: 50000n, files: 20000n, ffree: 5000n };
    fs.promises.statfs = async () => stats;
    const writer = await loadWriter();
    const write = key => writer.writeImmutable("primary", key, Buffer.of(1));
    // A one-block payload with two metadata blocks leaves exactly 5% at 10003.
    stats.bavail = 10002n;
    await assert.rejects(write("blocks"), { code: "ENOSPC" });
    stats.bavail++;
    await write("blocks");
    stats.bavail = 50000n;
    stats.ffree = 1000n;
    await assert.rejects(write("inodes"), { code: "ENOSPC" });
    stats.ffree++;
    await write("inodes");
    // btrfs reports no inode table at all; only the block reserve applies there.
    stats.files = 0n;
    stats.ffree = 0n;
    assert.equal((await writer.availability("primary")).state, "available");
    await write("no-inode-table");
    stats.bavail = 10002n;
    await assert.rejects(write("no-inode-table-full"), { code: "ENOSPC" });
    assert.deepEqual(fs.readdirSync(directory).sort(), ["blocks", "inodes", "no-inode-table"]);
  `,
  );
});

test("a replacement segment may use the capacity reserve that refuses new publication", async (t) => {
  await runStorageProbe(
    t,
    `
    const stats = { bsize: 4096n, blocks: 200000n, bfree: 10002n, bavail: 10002n, files: 0n, ffree: 0n };
    fs.promises.statfs = async () => stats;
    const writer = await loadWriter();
    await assert.rejects(writer.writeImmutable("primary", "segments/07/7.parquet", Buffer.of(1)), { code: "ENOSPC" });
    await writer.writeImmutable("primary", "segments/07/7.parquet", Buffer.of(2), true);
    assert.deepEqual([...(await writer.read("primary", "segments/07/7.parquet", 10))], [2]);
    await assert.rejects(writer.writeImmutable("primary", "segments/08/8.parquet", Buffer.of(1)), { code: "ENOSPC" });
    assert.deepEqual(fs.readdirSync(directory + "/segments").sort(), ["07"]);
  `,
  );
});

test("removing a segment file is idempotent and refuses keys outside the location", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-remove-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const writer = createArchiveWriter({ primary: directory });
  const key = archiveSegmentKey("513");
  await writer.writeImmutable("primary", key, Buffer.from("segment"));
  await writer.writeImmutable("primary", archiveSegmentKey("1"), Buffer.from("neighbour"));
  await writer.remove("primary", key);
  await assert.rejects(writer.read("primary", key, 100), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(directory, "segments", "01")), ["1.parquet"]);
  await writer.remove("primary", key);
  await writer.remove("primary", archiveSegmentKey("2"));
  assert.deepEqual(await readdir(join(directory, "segments")), ["01"]);
  for (const unsafe of ["../secret", "/etc/passwd", "segments/../01/1.parquet", "segments//1"]) {
    await assert.rejects(writer.remove("primary", unsafe), /relative/);
  }
  await symlink(directory, join(directory, "escape"));
  await assert.rejects(writer.remove("primary", `escape/${key}`), /private directory/);
  await assert.rejects(writer.remove("unknown", key), /Unknown/);
  assert.equal(
    Buffer.from(await writer.read("primary", archiveSegmentKey("1"), 100)).toString(),
    "neighbour",
  );
});

test("reusing an ancestor created before a crash requires its parent directory flush", async (t) => {
  await runStorageProbe(
    t,
    `
    await fs.promises.mkdir(directory + "/ancestor");
    let fail = true;
    failSyncWhen(path => fail && path === directory);
    const writer = await loadWriter();
    const write = () => writer.writeImmutable("primary", "ancestor/file", Buffer.from("evidence"));
    await assert.rejects(write(), { code: "EIO" });
    await assert.rejects(writer.read("primary", "ancestor/file", 100), { code: "ENOENT" });
    fail = false;
    await write();
  `,
  );
});

// Docker can spend most of this budget copying the image on a small runner.
// The fixture bounds each lock and status transition separately.
const archiveImageTimeoutMs = cpuScaledImageTimeoutMs(40_000);
test(
  "the packaged archive writer retries a lock outage and holds the exclusive lock across exec",
  { skip: !process.env.OCC_TEST_PRODUCTION_IMAGE, timeout: archiveImageTimeoutMs + 5_000 },
  async () => {
    const proof = await readFile("tests/fixtures/archive-writer-lock.mjs", "utf8");
    const { stdout } = await promisify(execFile)(
      "docker",
      [
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs",
        // Larger than the 16 MiB write reserve, so the writer can record the volume identity.
        "/archive:rw,uid=1000,gid=1000,mode=0700,size=32m",
        process.env.OCC_TEST_PRODUCTION_IMAGE!,
        "--input-type=module",
        "--eval",
        proof,
      ],
      { timeout: archiveImageTimeoutMs },
    );
    assert.match(stdout, /exclusive writer recovered/);
  },
);

test("archive runtime reports missing and read-only storage without a startup dependency", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "oce-archive-service-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "volume");
  await mkdir(directory);
  const writer = await startArchiveService({
    role: "writer",
    directory,
    locationId: "primary",
    host: "127.0.0.1",
    port: 0,
    progress: () =>
      ({
        scope: "archive_worker_process",
        pendingEvents: 2,
        oldestPendingAt: "2026-01-01T00:00:00.000Z",
        completedEvents: 3,
        lastFailureAt: null,
        reasonCode: null,
        privatePath: directory,
      }) as const,
  });
  t.after(() => close(writer));
  const reader = await startArchiveService({
    role: "reader",
    directory,
    locationId: "primary",
    host: "127.0.0.1",
    port: 0,
    writerStatusUrl: `http://127.0.0.1:${port(writer)}/internal/audit-archive/status`,
  });
  t.after(() => close(reader));
  const url = `http://127.0.0.1:${port(reader)}/internal/audit-archive/status`;
  const available = await fetchArchiveStatus(url, "primary");
  assert.equal(available.state, "available");
  // Range checks alone pass for null, which the parser reports when a field is missing.
  for (const field of ["totalBytes", "usedBytes", "availableBytes"] as const) {
    const count = available[field];
    assert.ok(Number.isSafeInteger(count) && count! >= 0, `${field}: ${count}`);
  }
  assert.ok(available.totalBytes! > 0);
  assert.ok(available.usedBytes! <= available.totalBytes!);
  assert.ok(available.availableBytes! <= available.totalBytes!);
  assert.equal(available.progress?.pendingEvents, 2);
  assert.ok(!JSON.stringify(available).includes(directory));
  await chmod(directory, 0o500);
  assert.equal((await fetchArchiveStatus(url, "primary")).state, "read_only");
  await chmod(directory, 0o700);
  await rename(directory, join(parent, "detached"));
  assert.equal((await fetchArchiveStatus(url, "primary")).state, "missing");
  await rename(join(parent, "detached"), directory);
  await close(writer);
  assert.equal((await fetchArchiveStatus(url, "primary")).state, "unavailable");
});

test("archive status preserves legacy full replies but rejects malformed new fields", async (t) => {
  let body: Record<string, unknown> = {
    state: "full",
    locationId: "primary",
    availableBytes: 0,
    totalBytes: 65536,
  };
  const server = createServer((_request, reply) => reply.end(JSON.stringify(body)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => close(server));
  const url = `http://127.0.0.1:${port(server)}/internal/audit-archive/status`;
  assert.deepEqual(await fetchArchiveStatus(url, "primary"), {
    ...body,
    usedBytes: null,
    progress: null,
  });
  const progress = {
    scope: ["archive_worker_process"],
    pendingEvents: 0,
    oldestPendingAt: null,
    completedEvents: 0,
    lastFailureAt: null,
    reasonCode: null,
  };
  for (const [name, malformed] of [
    ["negative used bytes", { usedBytes: -1 }],
    ["incomplete progress", { progress: {} }],
    ["non-string progress scope", { progress }],
    ["non-string archive state", { state: ["full"] }],
    ["available exceeds total", { availableBytes: 65537 }],
    ["used exceeds total", { usedBytes: 65537 }],
    ["used overlaps available", { availableBytes: 900, totalBytes: 1000, usedBytes: 101 }],
    [
      "invalid oldest pending calendar date",
      {
        progress: {
          ...progress,
          scope: "archive_worker_process",
          pendingEvents: 1,
          oldestPendingAt: "2026-02-30T00:00:00.000Z",
        },
      },
    ],
    [
      "invalid last failure calendar date",
      {
        progress: {
          ...progress,
          scope: "archive_worker_process",
          lastFailureAt: "2026-02-30T00:00:00.000Z",
        },
      },
    ],
  ] as const) {
    await t.test(name, async () => {
      body = {
        state: "full",
        locationId: "primary",
        availableBytes: 0,
        totalBytes: 65536,
        ...malformed,
      };
      assert.equal((await fetchArchiveStatus(url, "primary")).state, "unavailable");
    });
  }
  body = {
    state: "available",
    locationId: "primary",
    availableBytes: 800,
    totalBytes: 1000,
    usedBytes: 100,
    progress: {
      ...progress,
      scope: "archive_worker_process",
      pendingEvents: 1,
      oldestPendingAt: "2028-02-29T00:00:00.000Z",
      lastFailureAt: "2028-02-29T01:00:00.000Z",
    },
  };
  assert.equal(
    (await fetchArchiveStatus(url, "primary")).state,
    "available",
    "reserved blocks are valid",
  );
  body = {
    state: "available",
    locationId: "primary",
    availableBytes: null,
    totalBytes: null,
    usedBytes: null,
  };
  assert.equal(
    (await fetchArchiveStatus(url, "primary")).state,
    "available",
    "unknown legacy capacity remains valid",
  );
});

test("archive estimates require comparable, spaced capacity samples", () => {
  const samples = new ArchiveCapacitySamples();
  const status = {
    state: "available",
    locationId: "primary",
    totalBytes: 1000,
    usedBytes: 100,
    availableBytes: 900,
    progress: null,
  } as const;
  assert.equal(samples.observe(status, 0).estimatedDaysLeft, null);
  assert.equal(samples.observe({ ...status, availableBytes: 800 }, 59_999).estimatedDaysLeft, null);
  const measured = samples.observe({ ...status, availableBytes: 800 }, 60_000);
  assert.equal(measured.sampleWindowSeconds, 60);
  assert.ok(Math.abs(measured.estimatedDaysLeft! - (800 * 60) / 100 / 86400) < 1e-12);
  assert.ok(samples.observe({ ...status, availableBytes: 799 }, 61_000).estimatedDaysLeft! > 0);
  assert.equal(
    samples.observe({ ...status, availableBytes: 850 }, 120_000).estimatedDaysLeft,
    null,
  );
  assert.equal(samples.observe({ ...status, totalBytes: 2000 }, 180_000).estimatedDaysLeft, null);
  assert.equal(
    samples.observe({ ...status, state: "full", availableBytes: 0 }, 240_000).estimatedDaysLeft,
    null,
  );
});

test(
  "archive writer reports a genuinely full filesystem",
  {
    skip:
      process.env.OCC_TEST_ARCHIVE_FULL_REAL !== "1"
        ? "Select the disposable Docker tmpfs check."
        : false,
  },
  async () => {
    // An owned, networkless tmpfs fixture reaches ENOSPC without filling the host disk.
    const source = join(process.cwd(), "packages/occ/src/state/audit-archive-storage.ts");
    const service = join(process.cwd(), "apps/controller/src/audit-archive/service.ts");
    const evidence = join(process.cwd(), "apps/controller/src/audit-archive/evidence.ts");
    const script = `import { writeFileSync, statfsSync, mkdirSync, unlinkSync, readdirSync, symlinkSync } from "node:fs";
    import assert from "node:assert/strict";
    import { createArchiveReader, createArchiveWriter } from "/storage.ts";
    const make = () => createArchiveWriter({ primary: "/guard" });
    const old = createArchiveReader({ primary: "/guard" });
    const job = "segments/" + crypto.randomUUID();
    const mb = 1024 * 1024;
    const original = Buffer.alloc(4 * mb, 7);
    await make().writeImmutable("primary", job + "/existing", original);
    writeFileSync("/guard/other", Buffer.alloc(10 * mb));
    assert.equal((await make().availability("primary")).availableBytes, 18 * mb);
    await assert.rejects(make().writeImmutable("primary", job + "/existing", original), {code:"EEXIST"});
    assert.deepEqual(Buffer.from(await old.read("primary", job + "/existing", original.length)), original);
    await assert.rejects(make().writeImmutable("primary", job + "/different", original), {code:"ENOSPC"});
    symlinkSync("existing", "/guard/" + job + "/invalid");
    await assert.rejects(make().writeImmutable("primary", job + "/invalid", original), /regular file/);
    unlinkSync("/guard/" + job + "/invalid");
    await make().writeImmutable("primary", job + "/metadata", Buffer.alloc(128 * 1024));
    unlinkSync("/guard/other");
    await make().remove("primary", job + "/existing");
    await make().remove("primary", job + "/metadata");
    await make().writeImmutable("primary", "prior", Buffer.of(7));
    await make().writeImmutable("primary", job + "/segment", Buffer.alloc(mb));
    const interrupted = "/guard/" + job + "/.oce-archive-write-" + crypto.randomUUID();
    writeFileSync(interrupted, Buffer.alloc(14 * mb));
    const before = readdirSync("/guard/" + job);
    const next = () => make().writeImmutable("primary", job + "/index", Buffer.alloc(mb));
    assert.equal((await make().availability("primary")).state, "available");
    await assert.rejects(next(), { code: "ENOSPC" });
    await assert.rejects(next(), { code: "ENOSPC" });
    assert.deepEqual(readdirSync("/guard/" + job), before);
    assert.equal((await old.read("primary", "prior", 1))[0], 7);
    unlinkSync(interrupted);
    await next();
    const files = [];
    while (statfsSync("/guard").ffree > 258) {
      files.push("/guard/f" + files.length);
      writeFileSync(files.at(-1), "");
    }
    await assert.rejects(make().writeImmutable("primary", job + "/new/node", Buffer.of(1)), { code: "ENOSPC" });
    assert.equal(statfsSync("/guard").ffree, 258);
    writeFileSync("/guard/one", "");
    writeFileSync("/guard/two", "");
    assert.equal((await make().availability("primary")).state, "full");
    for (const file of files) unlinkSync(file);
    assert.throws(() => writeFileSync("/guard/fill", Buffer.alloc(32 * mb)), { code: "ENOSPC" });
    assert.equal(statfsSync("/guard").bavail, 0);
    // Removal still works on a filesystem with no free block at all.
    await make().remove("primary", job + "/segment");
    await make().remove("primary", job + "/index");
    assert.deepEqual(readdirSync("/guard/" + job), []);
    assert.equal((await old.read("primary", "prior", 1))[0], 7);
    try { writeFileSync("/archive/fill", Buffer.alloc(1024 * 1024)); } catch (e) { if (e.code !== "ENOSPC") throw e; }
    const status = await createArchiveWriter({ primary: "/archive" }).availability("primary");
    const fs = statfsSync("/archive", { bigint: true });
    if (status.state !== "full" || status.availableBytes !== Number(fs.bavail * fs.bsize) ||
        status.usedBytes !== Number((fs.blocks - fs.bfree) * fs.bsize) ||
        status.totalBytes !== Number(fs.blocks * fs.bsize)) throw Error(JSON.stringify(status));
    mkdirSync("/work/node_modules/@openclaw-enterprise/occ", { recursive: true });
    writeFileSync("/work/node_modules/@openclaw-enterprise/occ/package.json", JSON.stringify({ type: "module", exports: "./index.mjs" }));
    // This status-only fixture has no evidence credential or PostgreSQL catalog.
    writeFileSync("/work/node_modules/@openclaw-enterprise/occ/index.mjs", [
      'export * from "/storage.ts";',
      'export function readArchiveEvidence() { throw Error("Unexpected evidence read"); }',
      'export function archiveUnavailable() { throw Error("Unexpected evidence request"); }',
    ].join("\\n"));
    const { startArchiveService, fetchArchiveStatus } = await import("/work/service.ts");
    const progress = { scope: "archive_worker_process", pendingEvents: 2, oldestPendingAt: "2026-01-01T00:00:00.000Z", completedEvents: 3, lastFailureAt: "2026-01-02T00:00:00.000Z", reasonCode: "AUDIT_ARCHIVE_FULL" };
    const writer = await startArchiveService({ role: "writer", directory: "/archive", locationId: "primary", host: "127.0.0.1", port: 0, progress: () => progress });
    const writerUrl = "http://127.0.0.1:" + writer.address().port + "/internal/audit-archive/status";
    const reader = await startArchiveService({ role: "reader", directory: "/archive", locationId: "primary", host: "127.0.0.1", port: 0, writerStatusUrl: writerUrl });
    const denied = await fetch("http://127.0.0.1:" + reader.address().port + "/internal/audit-archive/evidence", { method: "POST" });
    assert.equal(denied.status, 404);
    const observed = await fetchArchiveStatus("http://127.0.0.1:" + reader.address().port + "/internal/audit-archive/status", "primary");
    if (observed.state !== "full" || JSON.stringify(observed.progress) !== JSON.stringify(progress)) throw Error(JSON.stringify(observed));
    reader.closeAllConnections(); writer.closeAllConnections(); reader.close(); writer.close();`;
    await promisify(execFile)(
      "docker",
      [
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--tmpfs",
        "/archive:rw,size=64k",
        "--tmpfs",
        "/guard:rw,size=32m,nr_inodes=320",
        "--mount",
        `type=bind,src=${source},dst=/storage.ts,readonly`,
        "--mount",
        `type=bind,src=${service},dst=/work/service.ts,readonly`,
        "--mount",
        `type=bind,src=${evidence},dst=/work/evidence.ts,readonly`,
        process.env.NODE_BASE_IMAGE ?? "node:24-bookworm-slim",
        "node",
        "--input-type=module",
        "-e",
        script,
      ],
      { timeout: 30_000 },
    );
  },
);

function segmentRow(i: number, details = "{}"): ArchiveRecord {
  return {
    installationId: "installation",
    namespaceId: i % 2 ? "" : "ns_ünïcødé",
    agentId: i % 2 ? "" : "agent-δ",
    id: `aud_00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
    occurredAt: `2026-01-01T00:00:00.${i.toString().padStart(6, "0")}Z`,
    kind: "mutation",
    actorId: "actor",
    action: "agent.updated",
    resourceKind: "agent",
    resourceId: `agent-${i}`,
    outcome: "success",
    details,
  };
}

/** Rewrite same-length text in the Parquet footer only, keeping the file valid Parquet. */
function patchFooter(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const file = Buffer.from(bytes);
  const footer = file.readUInt32LE(file.length - 8);
  const start = file.length - 8 - footer;
  const patched = Buffer.from(
    file
      .subarray(start, file.length - 8)
      .toString("latin1")
      .replaceAll(from, to),
    "latin1",
  );
  assert.notDeepEqual(patched, file.subarray(start, file.length - 8));
  return Buffer.concat([file.subarray(0, start), patched, file.subarray(file.length - 8)]);
}

test("a segment round-trips its rows and refuses rows it cannot hold", async () => {
  // Multibyte details just under 8 KiB, the largest row the source allows.
  const large = JSON.stringify({ note: "€文😀".repeat(800) });
  assert.ok(Buffer.byteLength(large) > 8000 && Buffer.byteLength(large) < 8192);
  const rows = Array.from({ length: 200 }, (_, i) => segmentRow(i, i % 3 ? large : "{}"));
  assert.deepEqual(await decodeArchiveSegment(encodeArchiveSegment(rows)), rows);
  const full = Array.from({ length: ARCHIVE_SEGMENT_ROWS }, (_, i) => segmentRow(i));
  assert.deepEqual(await decodeArchiveSegment(encodeArchiveSegment(full)), full);

  const tooLarge: ArchiveRecord[] = [];
  while (Buffer.byteLength(archiveRowsJson(tooLarge)) <= ARCHIVE_SEGMENT_BYTES) {
    tooLarge.push(segmentRow(tooLarge.length, large));
  }
  for (const refused of [
    [],
    [...full, segmentRow(ARCHIVE_SEGMENT_ROWS)],
    [segmentRow(1), segmentRow(2), segmentRow(1)],
    tooLarge,
  ]) {
    assert.throws(() => encodeArchiveSegment(refused), /Invalid archive segment rows/);
  }
  assert.doesNotThrow(() => encodeArchiveSegment(tooLarge.slice(1)));
});

test("segment decoding refuses truncated files and Parquet of another shape", async () => {
  const bytes = encodeArchiveSegment([segmentRow(1), segmentRow(2)]);
  const corrupt = { code: "AUDIT_ARCHIVE_SEGMENT_CORRUPT" };
  for (const damaged of [
    new Uint8Array(),
    bytes.subarray(0, bytes.length - 1),
    bytes.subarray(0, bytes.length >> 1),
    patchFooter(bytes, "oce.audit_archive", "oce.audit_archivX"),
    patchFooter(bytes, "outcome", "outcomX"),
  ]) {
    await assert.rejects(decodeArchiveSegment(damaged), corrupt);
  }
});

test("segment keys spread decimal IDs over 256 directories", () => {
  assert.equal(archiveSegmentKey("1"), "segments/01/1.parquet");
  assert.equal(archiveSegmentKey("255"), "segments/ff/255.parquet");
  assert.equal(archiveSegmentKey("256"), "segments/00/256.parquet");
  assert.equal(archiveSegmentKey("9223372036854775807"), "segments/ff/9223372036854775807.parquet");
  for (const id of ["", "0", "01", "-1", "1.5", "1e3", "0x10", " 1", "12345678901234567890"]) {
    assert.throws(() => archiveSegmentKey(id), /Invalid archive segment ID/);
  }
});
