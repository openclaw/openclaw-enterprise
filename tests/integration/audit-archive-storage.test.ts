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
import test from "node:test";

import { createArchiveReader, createArchiveWriter } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  fetchArchiveStatus,
  startArchiveService,
} from "../../apps/controller/src/audit-archive/service.ts";
import { ArchiveCapacitySamples } from "../../apps/controller/src/audit-archive/status.ts";
import {
  parseProductionChart,
  renderProductionChart,
  productionValues,
} from "../helpers/production-chart.ts";
import { findChartJob } from "../helpers/production-chart-resource.ts";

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
  volumeMounts: { name: string; readOnly: boolean }[];
  env: { name: string; value?: string; valueFrom?: unknown }[];
};
type Resource = {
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
    strategy: { type: string };
    template: {
      metadata: { labels: Record<string, string> };
      spec: { containers: Container[]; volumes: Volume[]; affinity?: unknown };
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
function archiveJob(resources: Resource[]): Resource | undefined {
  return resources.find(
    (resource) =>
      resource.kind === "Job" &&
      resource.metadata.name.startsWith("openclaw-enterprise-audit-archive-"),
  );
}
test("archive credential provisioning renders identically before installation and contains no credential", async () => {
  const first = await chart({ "auditArchive.enabled": true });
  const second = await chart({ "auditArchive.enabled": true });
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
  const deployment = archiveJob(first);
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
  identity?: Resource,
  retained?: Resource,
  overrides: Record<string, string | boolean> = {},
  isUpgrade = true,
): Promise<Resource[]> {
  const directory = await mkdtemp(join(tmpdir(), "oce-helm-lookup-"));
  const server = createServer((request, reply) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    let value: unknown;
    if (path === "/api/v1") {
      value = {
        kind: "APIResourceList",
        groupVersion: "v1",
        resources: [
          {
            name: "configmaps",
            singularName: "configmap",
            namespaced: true,
            kind: "ConfigMap",
            verbs: ["get"],
          },
          {
            name: "persistentvolumeclaims",
            singularName: "persistentvolumeclaim",
            namespaced: true,
            kind: "PersistentVolumeClaim",
            verbs: ["get"],
          },
        ],
      };
    } else if (path === "/apis/batch/v1") {
      value = {
        kind: "APIResourceList",
        groupVersion: "batch/v1",
        resources: [
          { name: "jobs", singularName: "job", namespaced: true, kind: "Job", verbs: ["get"] },
        ],
      };
    } else if (path === "/apis/apps/v1") {
      value = {
        kind: "APIResourceList",
        groupVersion: "apps/v1",
        resources: [
          {
            name: "deployments",
            singularName: "deployment",
            namespaced: true,
            kind: "Deployment",
            verbs: ["get"],
          },
        ],
      };
    } else if (
      path === "/api/v1/namespaces/openclaw-system/configmaps/openclaw-enterprise-audit-archive"
    ) {
      value = identity;
    } else if (
      path ===
      "/api/v1/namespaces/openclaw-system/persistentvolumeclaims/openclaw-enterprise-audit-archive"
    ) {
      value = retained;
    } else {
      reply.writeHead(404).end();
      return;
    }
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

test("archive chart isolates the retained claim and separates writer and reader mounts", async () => {
  const resources = await chart();
  const claim = named(resources, "PersistentVolumeClaim", "openclaw-enterprise-audit-archive")!;
  assert.equal(claim.metadata.annotations?.["helm.sh/resource-policy"], "keep");
  assert.deepEqual(claim.spec.accessModes, ["ReadWriteOnce"]);
  assert.equal(claim.spec.resources.requests.storage, "10Gi");
  assert.equal("storageClassName" in claim.spec, false);
  assert.equal(claim.metadata.annotations?.["helm.sh/hook"], "post-install");
  assert.equal(claim.metadata.annotations?.["helm.sh/hook-delete-policy"], "hook-failed");
  const archive = archiveJob(resources)!;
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
  assert.equal(claim.metadata.annotations?.["openclaw.dev/archive-location-id"], "primary");
  for (const component of ["api", "worker"]) {
    const pod = named(resources, "Deployment", `openclaw-enterprise-${component}`)!.spec.template
      .spec;
    assert.equal(
      pod.volumes.some(
        (volume: Volume) => volume.persistentVolumeClaim?.claimName === claim.metadata.name,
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

test("installation receipt selectors identify the initializer in multi-Job Helm renders", async () => {
  const release = "receipt";
  const attempt = "a".repeat(64);
  for (const isUpgrade of [false, true]) {
    const { stdout } = await renderProductionChart(
      { "auditArchive.enabled": true, "installation.attemptId": attempt },
      { release, isUpgrade },
    );
    const documents = await parseProductionChart(stdout);
    const jobs = documents.filter((document) => asRecord(document)?.kind === "Job");
    assert.equal(jobs.length, 2);
    assert.match(
      String(asRecord(asRecord(jobs[0])?.metadata)?.name),
      /^openclaw-enterprise-audit-archive-/,
    );
    const initializer = findChartJob(documents, `${release}-initialization`);
    const annotations = asRecord(initializer.metadata.annotations);
    assert.ok(annotations, "Expected initialization Job annotations");
    assert.equal(annotations["helm.sh/hook"], "pre-install,pre-upgrade");
    assert.equal(annotations["openclaw.dev/installation-attempt"], isUpgrade ? undefined : attempt);
  }
});

test("archive publication isolates database access and coordinates reader status with the locked writer", async () => {
  const disabled = await chart();
  const defaultPod = archiveJob(disabled)!.spec.template.spec;
  assert.equal(
    defaultPod.containers.some((c) => c.env.some((e) => e.name === "OCC_DATABASE_URL")),
    false,
  );
  assert.equal(
    named(disabled, "NetworkPolicy", "openclaw-enterprise-audit-archive-database"),
    undefined,
  );
  const enabled = await chart({
    "auditArchive.publication.enabled": true,
    "auditArchive.publication.minimumAgeSeconds": 3600,
    "auditArchive.publication.pressurePercent": 90,
  });
  const jobs = enabled.filter(
    (r) => r.kind === "Job" && r.metadata.name.startsWith("openclaw-enterprise-audit-archive-"),
  );
  assert.equal(jobs.length, 2);
  const writerJob = jobs.find(
    (j) => j.spec.template.metadata.labels["openclaw.dev/archive-role"] === "writer",
  )!;
  const readerJob = jobs.find(
    (j) => j.spec.template.metadata.labels["openclaw.dev/archive-role"] === "reader",
  )!;
  const [writer] = writerJob.spec.template.spec.containers;
  const [reader] = readerJob.spec.template.spec.containers;
  assert.equal(writerJob.spec.template.spec.containers.length, 1);
  assert.equal(readerJob.spec.template.spec.containers.length, 1);
  assert.deepEqual(writer!.args, ["apps/controller/src/archive-writer-lock.sh"]);
  assert.equal(writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_PUBLISH")?.value, "true");
  assert.ok(writer!.env.find((e) => e.name === "OCC_DATABASE_URL")?.valueFrom);
  assert.equal(
    reader!.env.some((e) => e.name === "OCC_DATABASE_URL"),
    false,
  );
  assert.equal(
    reader!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_REMOTE_WRITER")?.value,
    "true",
  );
  assert.equal(reader!.volumeMounts[0]!.readOnly, true);
  assert.equal(
    readerJob.spec.template.spec.volumes.find((v) => v.name === "audit-archive-credential")?.secret
      ?.optional,
    true,
  );
  assert.equal(
    writerJob.spec.template.spec.volumes.some((v) => v.name === "audit-archive-credential"),
    false,
  );
  assert.equal(
    writer!.env.some((e) => e.name === "OCC_AUDIT_ARCHIVE_READ_CREDENTIAL_FILE"),
    false,
  );
  assert.ok(readerJob.spec.template.spec.affinity);
  const db = named(enabled, "NetworkPolicy", "openclaw-enterprise-audit-archive-database")!;
  assert.equal(db.spec.podSelector.matchLabels?.["openclaw.dev/archive-role"], "writer");
  const readerEgress = named(
    enabled,
    "NetworkPolicy",
    "openclaw-enterprise-audit-archive-reader-egress",
  )!;
  assert.equal(readerEgress.spec.podSelector.matchLabels?.["openclaw.dev/archive-role"], "reader");
  assert.equal(JSON.stringify(readerEgress.spec.egress).includes("10.45.0.12"), false);
  await assert.rejects(
    renderProductionChart({ "auditArchive.publication.pressurePercent": 101 }),
    /between 1 and 100/,
  );
});

test("archive chart upgrades opt in and selected or existing claims preserve ownership", async () => {
  const fresh = await chart();
  const active = named(fresh, "ConfigMap", "openclaw-enterprise-audit-archive")!;
  const ordinary = await upgradeWithLookup(active);
  for (const kind of [
    "Secret",
    "ServiceAccount",
    "Role",
    "RoleBinding",
    "NetworkPolicy",
    "CronJob",
  ]) {
    const name =
      kind === "Secret"
        ? "openclaw-enterprise-audit-archive-read"
        : "openclaw-enterprise-audit-archive-credential";
    assert.deepEqual(
      named(ordinary, kind, name),
      named(fresh, kind, name),
      `${kind} matches offline and live candidate renders`,
    );
  }
  assert.equal(
    archiveJob(ordinary)!.spec.template.spec.volumes[0]!.persistentVolumeClaim!.claimName,
    "openclaw-enterprise-audit-archive",
  );
  assert.equal(named(ordinary, "PersistentVolumeClaim", active.metadata.name), undefined);
  const publishingUpgrade = await upgradeWithLookup(active, undefined, {
    "auditArchive.publication.enabled": true,
  });
  const upgradedJobs = publishingUpgrade.filter(
    (r) => r.kind === "Job" && r.metadata.name.startsWith("openclaw-enterprise-audit-archive-"),
  );
  assert.equal(upgradedJobs.length, 2);
  assert.ok(
    upgradedJobs.every(
      (j) =>
        j.spec.template.spec.volumes[0]?.persistentVolumeClaim?.claimName ===
        "openclaw-enterprise-audit-archive",
    ),
  );
  const sizedFresh = await chart({
    "auditArchive.size": "24Gi",
    "auditArchive.storageClass": "fast-private",
  });
  const sizedUpgrade = await upgradeWithLookup(
    named(sizedFresh, "ConfigMap", active.metadata.name)!,
  );
  assert.deepEqual(
    named(sizedUpgrade, "ConfigMap", active.metadata.name)!.data,
    named(sizedFresh, "ConfigMap", active.metadata.name)!.data,
  );
  const selectedFresh = await chart({
    "auditArchive.existingClaim": "retained-archive",
    "auditArchive.locationId": "loc-a",
  });
  const selectedOrdinary = await upgradeWithLookup(
    named(selectedFresh, "ConfigMap", active.metadata.name)!,
  );
  assert.equal(named(selectedOrdinary, "PersistentVolumeClaim", active.metadata.name), undefined);
  assert.equal(
    archiveJob(selectedOrdinary)!.spec.template.spec.volumes[0]!.persistentVolumeClaim!.claimName,
    "retained-archive",
  );
  const legacy = await chart({}, true);
  assert.equal(named(legacy, "PersistentVolumeClaim", active.metadata.name), undefined);
  assert.equal(archiveJob(legacy), undefined);
  const selected = await chart(
    {
      "auditArchive.enabled": true,
      "auditArchive.size": "24Gi",
      "auditArchive.storageClass": "fast-private",
    },
    true,
  );
  const claim = named(selected, "PersistentVolumeClaim", active.metadata.name)!;
  assert.equal(claim.spec.storageClassName, "fast-private");
  assert.equal(claim.spec.resources.requests.storage, "24Gi");
  assert.equal(claim.metadata.annotations?.["helm.sh/hook"], "pre-upgrade");
  const existing = await chart(
    { "auditArchive.enabled": true, "auditArchive.existingClaim": "retained-archive" },
    true,
  );
  assert.equal(named(existing, "PersistentVolumeClaim", active.metadata.name), undefined);
  assert.equal(
    archiveJob(existing)!.spec.template.spec.volumes[0]!.persistentVolumeClaim!.claimName,
    "retained-archive",
  );
  const disabled = await chart({ "auditArchive.enabled": false }, true);
  assert.deepEqual(
    disabled.filter((resource) => resource.kind === "Secret"),
    [],
  );
  const disabledApi = named(disabled, "Deployment", "openclaw-enterprise-api")!.spec.template.spec;
  assert.ok(!disabledApi.volumes.some((volume) => volume.name === "audit-archive-credential"));
  assert.ok(
    !disabledApi.containers[0]!.env.some((entry) =>
      entry.name.startsWith("OCC_AUDIT_ARCHIVE_READ_CREDENTIAL"),
    ),
  );
  assert.equal(archiveJob(disabled), undefined);
  assert.equal(named(disabled, "ConfigMap", active.metadata.name), undefined);
  assert.equal(named(disabled, "PersistentVolumeClaim", active.metadata.name), undefined);
  await assert.rejects(
    renderProductionChart({ "auditArchive.locationId": "../escape" }),
    /locationId/,
  );
  for (const size of ["0Gi", "00Gi", ".0Gi", "0e2"]) {
    await assert.rejects(renderProductionChart({ "auditArchive.size": size }), /positive/);
  }
});

test("rollback followed by opt-in restores a custom location from the retained claim", async () => {
  const fresh = await chart({
    "auditArchive.locationId": "custom-archive",
    "auditArchive.size": "24Gi",
    "auditArchive.storageClass": "private",
  });
  const retained = named(fresh, "PersistentVolumeClaim", "openclaw-enterprise-audit-archive")!;
  assert.equal(
    retained.metadata.annotations?.["openclaw.dev/archive-location-id"],
    "custom-archive",
  );
  const rollback = await chart({}, true);
  assert.equal(archiveJob(rollback), undefined);
  const enabled = await upgradeWithLookup(undefined, retained, { "auditArchive.enabled": true });
  assert.equal(
    named(enabled, "ConfigMap", retained.metadata.name)!.data?.locationId,
    "custom-archive",
  );
  assert.equal(named(enabled, "PersistentVolumeClaim", retained.metadata.name), undefined);
  await assert.rejects(
    upgradeWithLookup(undefined, retained, {
      "auditArchive.enabled": true,
      "auditArchive.locationId": "wrong",
    }),
    /cannot change/,
  );
});

test("reinstall restores a recognized retained claim and rejects identity conflicts", async () => {
  const fresh = await chart({
    "auditArchive.locationId": "custom-archive",
    "auditArchive.size": "24Gi",
    "auditArchive.storageClass": "private",
  });
  const retained = named(fresh, "PersistentVolumeClaim", "openclaw-enterprise-audit-archive")!;
  const reinstall = await upgradeWithLookup(undefined, retained, {}, false);
  assert.equal(named(reinstall, "PersistentVolumeClaim", retained.metadata.name), undefined);
  assert.deepEqual(named(reinstall, "ConfigMap", retained.metadata.name)!.data, {
    claim: retained.metadata.name,
    managed: "true",
    size: "24Gi",
    storageClass: "private",
    locationId: "custom-archive",
  });
  assert.equal(
    archiveJob(reinstall)!.spec.template.spec.volumes[0]?.persistentVolumeClaim?.claimName,
    retained.metadata.name,
  );
  await assert.rejects(
    upgradeWithLookup(undefined, retained, { "auditArchive.locationId": "other" }, false),
    /cannot change.*location/,
  );
  await assert.rejects(
    upgradeWithLookup(undefined, retained, { "auditArchive._provisionClaim": false }, false),
    /reserved for coordinated upgrades/,
  );
  await assert.rejects(
    upgradeWithLookup(
      undefined,
      retained,
      { "auditArchive.existingClaim": retained.metadata.name },
      false,
    ),
    /conflicts with the reserved managed archive claim/,
  );
  for (const mutate of [
    (claim: Resource) => {
      claim.metadata.labels!["app.kubernetes.io/instance"] = "other";
    },
    (claim: Resource) => {
      delete claim.metadata.labels!["app.kubernetes.io/managed-by"];
    },
    (claim: Resource) => {
      delete claim.metadata.annotations!["openclaw.dev/archive-location-id"];
    },
    (claim: Resource) => {
      claim.metadata.deletionTimestamp = "2026-01-01T00:00:00Z";
    },
  ]) {
    const unrecognized = structuredClone(retained);
    mutate(unrecognized);
    await assert.rejects(
      upgradeWithLookup(undefined, unrecognized, {}, false),
      /conflicts.*release|location identity/,
    );
  }
});

test("legacy upgrade reused values may omit the archive map", async () => {
  const resources = await chart({ auditArchive: "null" }, true);
  assert.equal(archiveJob(resources), undefined);
  assert.equal(
    named(resources, "PersistentVolumeClaim", "openclaw-enterprise-audit-archive"),
    undefined,
  );
});

test("legacy reused defaults allow opting in with only enabled=true", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-legacy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp("deploy/helm/openclaw-enterprise", directory, { recursive: true });
  await promisify(execFile)("yq", ["-i", "del(.auditArchive)", join(directory, "values.yaml")]);
  const rendered = await renderProductionChart(
    { "auditArchive.enabled": true },
    { isUpgrade: true, chartDirectory: directory },
  );
  const resources = (await parseProductionChart(rendered.stdout)).filter(Boolean) as Resource[];
  assert.equal(
    named(resources, "ConfigMap", "openclaw-enterprise-audit-archive")!.data?.locationId,
    "primary",
  );
  assert.equal(
    named(resources, "PersistentVolumeClaim", "openclaw-enterprise-audit-archive")!.spec.resources
      .requests.storage,
    "10Gi",
  );
  assert.equal(
    archiveJob(resources)!.spec.template.spec.containers.some((c) =>
      c.env.some((e) => e.name === "OCC_DATABASE_URL"),
    ),
    false,
  );
  const optedIn = await renderProductionChart(
    { "auditArchive.enabled": true, "auditArchive.publication.enabled": true },
    { isUpgrade: true, chartDirectory: directory },
  );
  const selected = (await parseProductionChart(optedIn.stdout)).filter(Boolean) as Resource[];
  const selectedWriter = selected.find(
    (r) =>
      r.kind === "Job" &&
      r.spec.template?.metadata.labels["openclaw.dev/archive-role"] === "writer",
  )!.spec.template.spec.containers[0]!;
  assert.equal(
    selectedWriter.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_MINIMUM_AGE_SECONDS")?.value,
    "604800",
  );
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
        `import { createArchiveWriter } from ${JSON.stringify(moduleUrl)}; await createArchiveWriter({primary:process.argv[1]}).writeImmutable("primary","batch.parquet",Buffer.alloc(128*1024*1024,7));`,
        directory,
      ],
      { stdio: "ignore" },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    const exited = once(child, "exit");
    while (true) {
      if ((await readdir(directory)).some((name) => name.startsWith(".oce-archive-write-"))) {
        child.kill("SIGKILL");
        break;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error("Writer exited before interruption.");
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await exited;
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

test("immutable publication and retries require file and directory sync", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-link-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = new URL(
    "../../packages/occ/src/state/audit-archive-storage.ts",
    import.meta.url,
  ).href;
  const code = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const d=process.argv[1], original=fs.promises.open;
    let failFile=true, failDirectory=false;
    fs.promises.open=async (...args)=>{
      const h=await original(...args), path=String(args[0]), sync=h.sync.bind(h);
      h.sync=async()=>{
        if ((failFile && path.includes(".oce-archive-write-")) || (failDirectory && path===d)) {
          throw Object.assign(new Error("injected sync failure"),{code:"EIO"});
        }
        return sync();
      };
      return h;
    };
    syncBuiltinESMExports();
    const {createArchiveWriter}=await import(${JSON.stringify(moduleUrl)});
    const w=createArchiveWriter({primary:d}), write=()=>w.writeImmutable("primary","batch.parquet",Buffer.from("evidence"));
    await assert.rejects(write(),{code:"EIO"});
    await assert.rejects(w.read("primary","batch.parquet",100),{code:"ENOENT"});
    failFile=false; failDirectory=true;
    await assert.rejects(write(),{code:"EIO"});
    await assert.rejects(write(),{code:"EIO"});
    failDirectory=false;
    await assert.rejects(write(),{code:"EEXIST"});
    assert.equal(Buffer.from(await w.read("primary","batch.parquet",100)).toString(),"evidence");
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, directory]);
});

test("archive cleanup stops at its deadline and resumes from disk", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-cleanup-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const writer = createArchiveWriter({ primary: directory });
  const epoch = "epochs/11111111-2222-4333-8444-555555555555";
  await writer.writeImmutable("primary", `${epoch}/file`, Buffer.from("evidence"));
  assert.equal(await writer.removeUnreferencedBatch("primary", epoch, 100, Date.now() - 1), false);
  assert.equal(
    Buffer.from(await writer.read("primary", `${epoch}/file`, 100)).toString(),
    "evidence",
  );
  assert.equal(await writer.removeUnreferencedBatch("primary", epoch, 100), true);
});

test("reusing an ancestor created before a crash requires its parent directory flush", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-ancestor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = new URL(
    "../../packages/occ/src/state/audit-archive-storage.ts",
    import.meta.url,
  ).href;
  const code = `import assert from "node:assert/strict"; import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module"; const d=process.argv[1]; await fs.promises.mkdir(d+"/ancestor"); const original=fs.promises.open; let fail=true; fs.promises.open=async(...args)=>{const h=await original(...args);if(String(args[0])===d){const sync=h.sync.bind(h);h.sync=async()=>{if(fail)throw Object.assign(new Error("ancestor flush failed"),{code:"EIO"});return sync();};}return h;};syncBuiltinESMExports();const {createArchiveWriter}=await import(${JSON.stringify(moduleUrl)});const w=createArchiveWriter({primary:d});await assert.rejects(w.writeImmutable("primary","ancestor/file",Buffer.from("evidence")),{code:"EIO"});await assert.rejects(w.read("primary","ancestor/file",100),{code:"ENOENT"});fail=false;await w.writeImmutable("primary","ancestor/file",Buffer.from("evidence"));`;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, directory]);
});

test(
  "writer retries a lock outage in the same Job and never starts a second writer",
  { timeout: 15_000 },
  async (t) => {
    const parent = await mkdtemp(join(tmpdir(), "oce-archive-lock-"));
    const directory = join(parent, "volume");
    await mkdir(directory);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const writerPort = port(probe);
    await close(probe);
    const flock = join(parent, "flock");
    await writeFile(
      flock,
      `#!/usr/bin/python3
import fcntl, os, sys
fd=os.open(sys.argv[3], os.O_RDWR|os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
os.set_inheritable(fd, True)
os.execvp(sys.argv[4], sys.argv[4:])
`,
      { mode: 0o700 },
    );
    const worker = join(parent, "worker.mjs");
    const service = new URL("../../apps/controller/src/audit-archive/service.ts", import.meta.url)
      .href;
    await writeFile(
      worker,
      `import {writeFile} from "node:fs/promises"; import {startArchiveService} from ${JSON.stringify(service)}; await writeFile(process.env.MARKER,"started"); await startArchiveService({role:"writer",directory:process.env.OCC_AUDIT_ARCHIVE_DIRECTORY,locationId:"primary",host:"127.0.0.1",port:Number(process.env.WRITER_PORT)});`,
    );
    const script = join(parent, "lock.sh");
    const source = await readFile("apps/controller/src/archive-writer-lock.sh", "utf8");
    await writeFile(
      script,
      source
        .replace("/usr/bin/flock", `"${flock}"`)
        .replace(
          "node apps/controller/src/archive-storage.mjs writer",
          `"${process.execPath}" "${worker}"`,
        ),
    );
    const reader = await startArchiveService({
      role: "reader",
      directory,
      locationId: "primary",
      host: "127.0.0.1",
      port: 0,
      writerStatusUrl: `http://127.0.0.1:${writerPort}/internal/audit-archive/status`,
    });
    const url = `http://127.0.0.1:${port(reader)}/internal/audit-archive/status`;
    const children: ReturnType<typeof spawn>[] = [];
    t.after(async () => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      }
      await close(reader);
      await chmod(directory, 0o700);
      await rm(parent, { recursive: true, force: true });
    });
    const launch = (marker: string) => {
      const child = spawn("/bin/sh", [script], {
        env: {
          ...process.env,
          OCC_AUDIT_ARCHIVE_DIRECTORY: directory,
          WRITER_PORT: String(writerPort),
          MARKER: marker,
        },
        stdio: "ignore",
      });
      children.push(child);
      return child;
    };
    const waitFor = async (check: () => Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (await check()) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("archive lock did not recover");
    };
    await chmod(directory, 0o500);
    const first = launch(join(parent, "first"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await fetchArchiveStatus(url, "primary")).state, "unavailable");
    assert.equal(first.exitCode, null);
    await chmod(directory, 0o700);
    await waitFor(async () => (await fetchArchiveStatus(url, "primary")).state === "available");
    assert.equal(first.exitCode, null, "the same Job/container recovered");
    const secondMarker = join(parent, "second");
    const second = launch(secondMarker);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await assert.rejects(readFile(secondMarker), { code: "ENOENT" });
    const firstExit = once(first, "exit");
    first.kill("SIGTERM");
    await firstExit;
    await waitFor(async () => {
      try {
        return (await readFile(secondMarker, "utf8")) === "started";
      } catch {
        return false;
      }
    });
    await waitFor(async () => (await fetchArchiveStatus(url, "primary")).state === "available");
    const secondExit = once(second, "exit");
    second.kill("SIGTERM");
    await secondExit;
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
  assert.ok(available.totalBytes! > 0);
  assert.ok(available.usedBytes! >= 0 && available.usedBytes! <= available.totalBytes!);
  assert.ok(available.availableBytes! >= 0 && available.availableBytes! <= available.totalBytes!);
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
    scope: ["installation"],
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
    const script = `import { writeFileSync, statfsSync } from "node:fs";
    import { createArchiveWriter } from "/storage.ts";
    try { writeFileSync("/archive/fill", Buffer.alloc(1024 * 1024)); } catch (e) { if (e.code !== "ENOSPC") throw e; }
    const status = await createArchiveWriter({ primary: "/archive" }).availability("primary");
    const fs = statfsSync("/archive", { bigint: true });
    if (status.state !== "full" || status.availableBytes !== Number(fs.bavail * fs.bsize) ||
        status.usedBytes !== Number((fs.blocks - fs.bfree) * fs.bsize) ||
        status.totalBytes !== Number(fs.blocks * fs.bsize)) throw Error(JSON.stringify(status));`;
    await promisify(execFile)(
      "docker",
      [
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--tmpfs",
        "/archive:rw,size=64k",
        "--mount",
        `type=bind,src=${source},dst=/storage.ts,readonly`,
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
