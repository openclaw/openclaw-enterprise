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
import { removeArchiveScratch } from "../../apps/controller/src/audit-archive/volume.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  fetchArchiveStatus,
  startArchiveService,
} from "../../apps/controller/src/audit-archive/service.ts";
import {
  goToolEnvironment,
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
type Volume = { name: string; persistentVolumeClaim?: { claimName: string } };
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
function named(resources: Resource[], kind: string, name: string): Resource | undefined {
  return resources.find((resource) => resource.kind === kind && resource.metadata.name === name);
}

/**
 * Plain `helm template` and the same render with cluster access, plus every path Helm requested.
 * The cluster serves discovery for the initialization Job and archive StatefulSet lookups and
 * only the given live StatefulSets; every other object is absent.
 */
async function renderWithCluster(
  values: Record<string, string | boolean>,
  isUpgrade: boolean,
  live: Resource[] = [],
) {
  const directory = await mkdtemp(join(tmpdir(), "oce-archive-cluster-"));
  const requests: string[] = [];
  const discovery: Record<string, [string, string]> = {
    "/apis/apps/v1": ["statefulsets", "StatefulSet"],
    "/apis/batch/v1": ["jobs", "Job"],
  };
  const objects = new Map(
    live.map((set) => [
      `/apis/apps/v1/namespaces/openclaw-system/statefulsets/${set.metadata.name}`,
      set,
    ]),
  );
  const server = createServer((request, reply) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(path);
    const resource = discovery[path];
    const value: unknown = resource
      ? {
          kind: "APIResourceList",
          groupVersion: path.replace(/^\/apis\//u, ""),
          resources: [
            {
              name: resource[0],
              singularName: resource[0].slice(0, -1),
              namespaced: true,
              kind: resource[1],
              verbs: ["get"],
            },
          ],
        }
      : objects.get(path);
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
      ...Object.entries({ ...productionValues, ...values }).flatMap(([key, value]) => [
        "--set",
        `${key}=${value}`,
      ]),
    ];
    const run = (extra: string[]) =>
      promisify(execFile)(process.env.OCC_HELM_BIN ?? "helm", [...args, ...extra], {
        env: goToolEnvironment(),
        maxBuffer: 2_000_000,
      });
    const plain = await run([]);
    const live = await run(["--dry-run=server", "--kubeconfig", config]);
    return { plain: plain.stdout, live: live.stdout, requests };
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
  assert.deepEqual(claim.spec.accessModes, ["ReadWriteOnce"]);
  assert.equal(claim.spec.resources.requests.storage, "10Gi");
  assert.equal("storageClassName" in claim.spec, false);
  assert.equal(archive.metadata.annotations?.["helm.sh/hook"], undefined);
  const containers = archive.spec.template.spec.containers;
  assert.deepEqual(
    containers.map((container: Container) => [container.name, container.volumeMounts[0]!.readOnly]),
    [
      ["writer", false],
      ["reader", true],
    ],
  );
  for (const container of containers) {
    assert.equal(container.command, undefined);
    assert.deepEqual(container.args, ["apps/controller/src/archive-storage.mjs", container.name]);
  }
  // Wait for the reader to listen without making readiness perform a disk write.
  const reader = containers[1]!;
  const probePort = reader.readinessProbe?.tcpSocket?.port;
  assert.equal(reader.ports?.find((p) => p.name === probePort)?.containerPort, 8080);
  for (const container of containers) {
    assert.equal(
      container.env.find(({ name }) => name === "OCC_AUDIT_ARCHIVE_LOCATION_ID")?.value,
      "primary",
    );
  }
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

test("the archive render has no hooks, reads only the publication guard and matches plain helm template", async () => {
  const publishing = { ...enabled, "auditArchive.publication.enabled": true };
  for (const [values, isUpgrade, archiveRequests] of [
    [enabled, false, []],
    [publishing, false, []],
    // An upgrade that does not keep publication on reads the live StatefulSet's annotation.
    [enabled, true, ["/apis/apps/v1", `/apis/apps/v1/namespaces/openclaw-system/statefulsets/${archiveName}`]],
    [publishing, true, []],
  ] as const) {
    const { plain, live, requests } = await renderWithCluster(values, isUpgrade);
    assert.equal(live, plain);
    // Apart from that guard, only the initialization Job lookup on install reads the cluster.
    assert.deepEqual(
      [
        ...new Set(
          requests.filter(
            (path) =>
              !/^\/apis\/batch\/v1(\/namespaces\/openclaw-system\/jobs\/oce-[a-z]+)?$/u.test(
                path,
              ),
          ),
        ),
      ],
      archiveRequests,
    );
    const archive = (await parseProductionChart(plain))
      .filter(Boolean)
      .filter((resource) =>
        (resource as Resource).metadata.name.startsWith(archiveName),
      ) as Resource[];
    assert.deepEqual(
      archive.map(({ kind }) => kind).sort(),
      values === publishing
        ? ["NetworkPolicy", "NetworkPolicy", "Service", "Service", "StatefulSet"]
        : ["NetworkPolicy", "Service", "Service", "StatefulSet"],
    );
    for (const resource of archive) {
      assert.equal(resource.metadata.annotations?.["helm.sh/hook"], undefined);
    }
  }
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
    renderProductionChart({ ...enabled, "auditArchive.storageClass": "Fast_Class" }),
    /auditArchive.storageClass/,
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
    // Argo CD renders offline: nothing reads the live StatefulSet, so publication renders.
    const publishing = await chart({
      ...values,
      ...enabled,
      "auditArchive.publication.enabled": true,
    });
    assert.ok(named(publishing, "NetworkPolicy", `${archiveName}-database`));
    for (const resource of [...resources, ...optedIn, ...publishing]) {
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
  const set = named(resources, "StatefulSet", archiveName)!;
  assert.equal(
    set.spec.template.spec.containers[0]!.env.find(
      ({ name }) => name === "OCC_AUDIT_ARCHIVE_LOCATION_ID",
    )?.value,
    "primary",
  );
  assert.equal(set.spec.volumeClaimTemplates![0]!.spec.resources.requests.storage, "10Gi");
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

test("archive publication gives database access only to the writer container", async () => {
  const storageOnly = await chart(enabled);
  const plain = named(storageOnly, "StatefulSet", archiveName)!;
  assert.equal(plain.metadata.annotations?.["openclaw.dev/archive-publication"], "false");
  assert.equal(
    plain.spec.template.spec.containers.some((c) =>
      c.env.some((e) => e.name.startsWith("OCC_AUDIT_ARCHIVE_P") || e.name.includes("DATABASE")),
    ),
    false,
  );
  assert.equal(
    named(storageOnly, "NetworkPolicy", "openclaw-enterprise-audit-archive-database"),
    undefined,
  );
  const resources = await chart({
    ...enabled,
    "auditArchive.publication.enabled": true,
    "auditArchive.publication.minimumAgeSeconds": 3600,
    "auditArchive.publication.pressurePercent": 90,
    "database.caSecretName": "database-ca",
  });
  assert.equal(
    resources.some((r) => r.kind === "Job" && r.metadata.name.includes("audit-archive")),
    false,
  );
  assert.deepEqual(
    resources
      .filter((r) => r.metadata.name.startsWith(archiveName))
      .map((r) => `${r.kind}/${r.metadata.name}`)
      .sort(),
    [
      `NetworkPolicy/${archiveName}-database`,
      `NetworkPolicy/${archiveName}-ingress`,
      `Service/${archiveName}`,
      `Service/${archiveName}-pods`,
      `StatefulSet/${archiveName}`,
    ],
  );
  const archive = named(resources, "StatefulSet", archiveName)!;
  assert.equal(archive.metadata.annotations?.["openclaw.dev/archive-publication"], "true");
  const [writer, reader] = archive.spec.template.spec.containers;
  assert.equal(writer!.name, "writer");
  assert.deepEqual(writer!.args, ["apps/controller/src/archive-storage.mjs", "writer"]);
  const value = (c: Container, name: string) => c.env.find((e) => e.name === name)?.value;
  assert.equal(value(writer!, "OCC_AUDIT_ARCHIVE_PUBLISH"), "true");
  assert.equal(value(writer!, "OCC_AUDIT_ARCHIVE_PAUSED"), "false");
  assert.equal(value(writer!, "OCC_AUDIT_ARCHIVE_MINIMUM_AGE_SECONDS"), "3600");
  assert.equal(value(writer!, "OCC_AUDIT_ARCHIVE_PRESSURE_PERCENT"), "90");
  assert.deepEqual(
    writer!.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_DATABASE_URL")?.valueFrom,
    { secretKeyRef: { name: "occ-audit-archive-database", key: "writer-url" } },
  );
  assert.equal(
    writer!.env.some((e) => e.name === "OCC_DATABASE_URL"),
    false,
  );
  assert.deepEqual(
    writer!.volumeMounts.map((m) => [m.name, m.readOnly]),
    [
      ["archive", false],
      ["database-ca", true],
    ],
  );
  assert.equal(reader!.name, "reader");
  assert.deepEqual(
    reader!.env.map((e) => e.name),
    ["OCC_AUDIT_ARCHIVE_LOCATION_ID", "OCC_AUDIT_ARCHIVE_DIRECTORY"],
  );
  assert.deepEqual(
    reader!.volumeMounts.map((m) => [m.name, m.readOnly]),
    [["archive", true]],
  );
  assert.deepEqual(
    archive.spec.template.spec.volumes.map((v) => v.name),
    ["database-ca"],
  );
  const database = named(resources, "NetworkPolicy", `${archiveName}-database`)!;
  assert.deepEqual(database.spec.podSelector.matchLabels, {
    "app.kubernetes.io/name": "openclaw-enterprise",
    "app.kubernetes.io/instance": "oce",
    "app.kubernetes.io/component": "audit-archive",
  });
  assert.match(JSON.stringify(database.spec.egress), /"cidr":"10\.45\.0\.12\/32"/);
  assert.match(JSON.stringify(database.spec.egress), /"port":5432/);
  const publishing = { ...enabled, "auditArchive.publication.enabled": true };
  for (const [values, refusal] of [
    [
      { ...publishing, "auditArchive.publication.databaseSecretName": "occ-database" },
      /dedicated Secret/,
    ],
    [{ ...publishing, "auditArchive.publication.pressurePercent": 101 }, /between 1 and 100/],
    [{ ...publishing, "auditArchive.publication.minimumAgeSeconds": 0 }, /between 1 and 315360000/],
    [{ ...enabled, "auditArchive.publication.paused": true }, /cleanup worker enabled/],
    [{ "auditArchive.publication.enabled": true }, /requires auditArchive.enabled/],
  ] as const) {
    await assert.rejects(renderProductionChart(values), refusal);
  }
});

test("an upgrade refuses to disable publication once the live StatefulSet records it", async () => {
  const publishing = { ...enabled, "auditArchive.publication.enabled": true };
  const live = named(await chart(publishing), "StatefulSet", archiveName)!;
  for (const values of [{}, { "auditArchive.enabled": false }, enabled]) {
    await assert.rejects(renderWithCluster(values, true, [live]), /cannot be disabled/);
  }
  const paused = await renderWithCluster(
    { ...publishing, "auditArchive.publication.paused": true },
    true,
    [live],
  );
  const writer = named(
    (await parseProductionChart(paused.live)).filter(Boolean) as Resource[],
    "StatefulSet",
    archiveName,
  )!.spec.template.spec.containers[0]!;
  assert.equal(writer.env.find((e) => e.name === "OCC_AUDIT_ARCHIVE_PAUSED")?.value, "true");
  // A storage-only predecessor carries no publication record and may still be disabled.
  const storageOnly = named(await chart(enabled), "StatefulSet", archiveName)!;
  const disabled = await renderWithCluster({}, true, [storageOnly]);
  assert.equal(
    named(
      (await parseProductionChart(disabled.live)).filter(Boolean) as Resource[],
      "StatefulSet",
      archiveName,
    ),
    undefined,
  );
  // Without cluster access there is nothing to look up, so an offline render succeeds.
  assert.equal(named(await chart({}, true), "StatefulSet", archiveName), undefined);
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

test("the writer reaps only its own unpublished scratch and leaves other files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oce-archive-scratch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scratch = join(root, ".oce-archive-write-12345678-1234-1234-1234-123456789abc");
  const probe = join(root, ".oce-archive-probe-12345678-1234-1234-1234-123456789abc");
  const retained = join(root, "older.parquet");
  const similar = join(root, ".oce-archive-write-user");
  for (const file of [scratch, probe, retained, similar]) {
    await writeFile(file, "contents");
  }
  await removeArchiveScratch(root);
  await assert.rejects(readFile(scratch), { code: "ENOENT" });
  await assert.rejects(readFile(probe), { code: "ENOENT" });
  assert.equal(await readFile(retained, "utf8"), "contents");
  assert.equal(await readFile(similar, "utf8"), "contents");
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
    writeFileSync("/work/node_modules/@openclaw-enterprise/occ/index.mjs", 'export * from "/storage.ts";');
    const { startArchiveService, fetchArchiveStatus } = await import("/work/service.ts");
    const progress = { scope: "archive_worker_process", pendingEvents: 2, oldestPendingAt: "2026-01-01T00:00:00.000Z", completedEvents: 3, lastFailureAt: "2026-01-02T00:00:00.000Z", reasonCode: "AUDIT_ARCHIVE_FULL" };
    const writer = await startArchiveService({ role: "writer", directory: "/archive", locationId: "primary", host: "127.0.0.1", port: 0, progress: () => progress });
    const writerUrl = "http://127.0.0.1:" + writer.address().port + "/internal/audit-archive/status";
    const reader = await startArchiveService({ role: "reader", directory: "/archive", locationId: "primary", host: "127.0.0.1", port: 0, writerStatusUrl: writerUrl });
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
