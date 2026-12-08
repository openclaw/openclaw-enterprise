import assert from "node:assert/strict";
import { mkdtemp, chmod, mkdir, rename, rm, symlink, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import test from "node:test";

import { createArchiveReader, createArchiveWriter } from "../../packages/occ/src/index.ts";
import {
  fetchArchiveStatus,
  startArchiveService,
} from "../../apps/controller/src/audit-archive/service.ts";
import {
  parseProductionChart,
  renderProductionChart,
  productionValues,
} from "../helpers/production-chart.ts";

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
  volumeMounts: { readOnly: boolean }[];
};
type Resource = {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  spec: {
    accessModes: string[];
    storageClassName?: string;
    resources: { requests: { storage: string } };
    replicas: number;
    strategy: { type: string };
    template: { spec: { containers: Container[]; volumes: Volume[] } };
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
function archiveJob(resources: Resource[]): Resource | undefined {
  return resources.find(
    (resource) =>
      resource.kind === "Job" &&
      resource.metadata.name.startsWith("openclaw-enterprise-audit-archive-"),
  );
}
function named(resources: Resource[], kind: string, name: string): Resource | undefined {
  return resources.find((resource) => resource.kind === kind && resource.metadata.name === name);
}

async function upgradeWithLookup(identity: Resource): Promise<Resource[]> {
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
    } else {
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
      "--is-upgrade",
      "--dry-run=server",
      "--kubeconfig",
      config,
      ...Object.entries(productionValues).flatMap(([key, value]) => ["--set", `${key}=${value}`]),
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
    containers.map((container: Container) => [container.name, container.volumeMounts[0]!.readOnly]),
    [
      ["writer", false],
      ["reader", true],
    ],
  );
  assert.deepEqual(containers[0]!.command, ["/usr/bin/flock"]);
  assert.ok(containers[0]!.args?.includes("-F"));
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

test("archive chart upgrades opt in and selected or existing claims preserve ownership", async () => {
  const fresh = await chart();
  const active = named(fresh, "ConfigMap", "openclaw-enterprise-audit-archive")!;
  const ordinary = await upgradeWithLookup(active);
  assert.equal(
    archiveJob(ordinary)!.spec.template.spec.volumes[0]!.persistentVolumeClaim!.claimName,
    "openclaw-enterprise-audit-archive",
  );
  assert.equal(named(ordinary, "PersistentVolumeClaim", active.metadata.name), undefined);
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
  assert.equal(archiveJob(disabled), undefined);
  assert.equal(named(disabled, "ConfigMap", active.metadata.name), undefined);
  assert.equal(named(disabled, "PersistentVolumeClaim", active.metadata.name), undefined);
  await assert.rejects(
    renderProductionChart({ "auditArchive.locationId": "../escape" }),
    /locationId/,
  );
  for (const size of ["0Gi", "00Gi", ".0Gi", "0e2"])
    await assert.rejects(renderProductionChart({ "auditArchive.size": size }), /positive/);
});

test("legacy upgrade reused values may omit the archive map", async () => {
  const resources = await chart({ auditArchive: "null" }, true);
  assert.equal(archiveJob(resources), undefined);
  assert.equal(
    named(resources, "PersistentVolumeClaim", "openclaw-enterprise-audit-archive"),
    undefined,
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
  await chmod(directory, 0o500);
  assert.equal((await fetchArchiveStatus(url, "primary")).state, "read_only");
  await chmod(directory, 0o700);
  await rename(directory, join(parent, "detached"));
  assert.equal((await fetchArchiveStatus(url, "primary")).state, "missing");
  await rename(join(parent, "detached"), directory);
  await close(writer);
  assert.equal((await fetchArchiveStatus(url, "primary")).state, "unavailable");
});
