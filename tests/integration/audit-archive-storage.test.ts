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
type Volume = { name: string; persistentVolumeClaim?: { claimName: string } };
type Container = {
  name: string;
  command?: string[];
  args?: string[];
  ports?: { name: string; containerPort: number }[];
  readinessProbe?: { tcpSocket?: { port: string } };
  volumeMounts: { readOnly: boolean }[];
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
  spec: {
    accessModes: string[];
    storageClassName?: string;
    resources: { requests: { storage: string } };
    replicas: number;
    serviceName: string;
    clusterIP?: string;
    type?: string;
    updateStrategy: { type: string };
    volumeClaimTemplates?: Resource[];
    persistentVolumeClaimRetentionPolicy?: { whenScaled: string; whenDeleted: string };
    template: {
      spec: {
        containers: Container[];
        volumes: Volume[];
        restartPolicy: string;
        automountServiceAccountToken: boolean;
        securityContext: Record<string, unknown>;
      };
    };
    ingress: { from: { podSelector: { matchLabels: Record<string, string> } }[] }[];
    podSelector: { matchExpressions: { values: string[] }[] };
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
      "/api/v1": [["persistentvolumeclaims", "PersistentVolumeClaim"]],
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
    containers.map((container: Container) => [container.name, container.volumeMounts[0]!.readOnly]),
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
        "/archive:rw,uid=1000,gid=1000,mode=0700,size=8m",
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
    const script = `import { writeFileSync, statfsSync, mkdirSync } from "node:fs";
    import { createArchiveWriter } from "/storage.ts";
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
