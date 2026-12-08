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
import {
  parseProductionChart,
  renderProductionChart,
  productionValues,
} from "../helpers/production-chart.ts";
import { findChartJob } from "../helpers/production-chart-resource.ts";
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
    containers.map((container: Container) => [container.name, container.volumeMounts[0]!.readOnly]),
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
    undefined,
    { "auditArchive.existingClaim": "retained-archive", "auditArchive.locationId": "loc-a" },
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
  await assert.rejects(
    upgradeWithLookup(undefined, retained, {
      "auditArchive.enabled": true,
      "auditArchive.existingClaim": retained.metadata.name,
      "auditArchive.locationId": "wrong",
    }),
    /reserved managed archive claim/,
  );
});

test("active archive identity rejects drift and unsupported size changes", async () => {
  const active = named(await chart(), "ConfigMap", "openclaw-enterprise-audit-archive")!;
  const frozen = { "auditArchive.enabled": true, "auditArchive._provisionClaim": false };
  const offline = await chart(frozen, true);
  const live = await upgradeWithLookup(active, undefined, frozen);
  assert.deepEqual(
    named(live, "ConfigMap", active.metadata.name)?.data,
    named(offline, "ConfigMap", active.metadata.name)?.data,
  );
  assert.deepEqual(
    archiveJob(live)?.spec.template.spec.volumes,
    archiveJob(offline)?.spec.template.spec.volumes,
  );
  await assert.rejects(
    upgradeWithLookup(active, undefined, { "auditArchive.size": "20Gi" }),
    /cannot change an active archive claim/,
  );
  for (const change of [
    { claim: "different-private-claim" },
    { locationId: "bad/id" },
    { locationId: "different" },
    { size: "20Gi" },
  ]) {
    const drifted = structuredClone(active);
    Object.assign(drifted.data!, change);
    await assert.rejects(
      upgradeWithLookup(drifted, undefined, frozen),
      /archive identity|frozen upgrade candidate/,
    );
  }
  const redirected = structuredClone(active);
  Object.assign(redirected.data!, { managed: "false", claim: "another-pvc" });
  await assert.rejects(upgradeWithLookup(redirected), /archive.*claim|ownership/);
});

test("a direct upgrade can reuse prepared provisioning values only for the original claim attempt", async () => {
  const fresh = await chart({
    "auditArchive.locationId": "custom-archive",
    "auditArchive.size": "1024Mi",
  });
  const name = "openclaw-enterprise-audit-archive";
  const identity = named(fresh, "ConfigMap", name)!;
  const claim = named(fresh, "PersistentVolumeClaim", name)!;
  const attempt = "11111111-1111-4111-8111-111111111111";
  claim.metadata.annotations!["openclaw.dev/upgrade-attempt"] = attempt;
  claim.spec.resources.requests.storage = "1Gi";
  const prepared = {
    "auditArchive.enabled": true,
    "auditArchive.locationId": "custom-archive",
    "auditArchive.size": "1024Mi",
    "auditArchive._provisionClaim": true,
    "installation.upgradeAttemptId": attempt,
  };
  const reused = await upgradeWithLookup(identity, claim, prepared);
  assert.equal(named(reused, "PersistentVolumeClaim", name), undefined);
  assert.equal(
    archiveJob(reused)?.spec.template.spec.volumes[0]?.persistentVolumeClaim?.claimName,
    name,
  );
  await assert.rejects(upgradeWithLookup(identity, undefined, prepared), /provisioning attempt/);
  claim.metadata.annotations!["openclaw.dev/upgrade-attempt"] =
    "22222222-2222-4222-8222-222222222222";
  await assert.rejects(upgradeWithLookup(identity, claim, prepared), /provisioning attempt/);
});

test("a coordinated PVC-only retry preserves its frozen identity across offline and live renders", async () => {
  const name = "openclaw-enterprise-audit-archive";
  const original = await chart({ "auditArchive.size": "1024Mi" });
  const retained = named(original, "PersistentVolumeClaim", name)!;
  retained.metadata.annotations!["openclaw.dev/upgrade-attempt"] =
    "11111111-1111-4111-8111-111111111111";
  retained.spec.resources.requests.storage = "1Gi";
  retained.spec.storageClassName = "standard";
  const candidate = {
    "auditArchive.enabled": true,
    "auditArchive.size": "1024Mi",
    "auditArchive.storageClass": "",
    "auditArchive._provisionClaim": false,
    "installation.upgradeAttemptId": "22222222-2222-4222-8222-222222222222",
  };
  const offline = await chart(candidate, true);
  const live = await upgradeWithLookup(undefined, retained, candidate);
  assert.deepEqual(named(live, "ConfigMap", name)?.data, named(offline, "ConfigMap", name)?.data);
  assert.deepEqual(live, offline);
  assert.equal(named(live, "ConfigMap", name)?.data?.size, "1024Mi");
  assert.equal(named(live, "ConfigMap", name)?.data?.storageClass, "");
  for (const mutate of [
    (claim: Resource) => {
      claim.spec.resources.requests.storage = "2Gi";
    },
    (claim: Resource) => {
      claim.metadata.labels!["app.kubernetes.io/instance"] = "other";
    },
  ]) {
    const conflicting = structuredClone(retained);
    mutate(conflicting);
    await assert.rejects(
      upgradeWithLookup(undefined, conflicting, candidate),
      /retained archive claim/,
    );
  }
  await assert.rejects(
    upgradeWithLookup(undefined, retained, {
      ...candidate,
      "auditArchive.storageClass": "private",
    }),
    /storageClass cannot change/,
  );
});

test("direct re-enablement validates a retained claim despite saved provisioning values", async () => {
  const resources = await chart({
    "auditArchive.locationId": "custom-archive",
    "auditArchive.size": "1024Mi",
  });
  const name = "openclaw-enterprise-audit-archive";
  const retained = named(resources, "PersistentVolumeClaim", name)!;
  const attempt = "11111111-1111-4111-8111-111111111111";
  retained.metadata.annotations!["openclaw.dev/upgrade-attempt"] = attempt;
  retained.spec.resources.requests.storage = "1Gi";
  for (const provision of [true, false]) {
    const saved = {
      "auditArchive.enabled": true,
      "auditArchive.locationId": "custom-archive",
      "auditArchive.size": "1024Mi",
      "auditArchive._provisionClaim": provision,
      "installation.upgradeAttemptId": attempt,
    };
    const enabled = await upgradeWithLookup(undefined, retained, saved);
    assert.equal(named(enabled, "PersistentVolumeClaim", name), undefined);
    assert.equal(named(enabled, "ConfigMap", name)?.data?.locationId, "custom-archive");
    for (const mutate of [
      (claim: Resource) => {
        claim.metadata.labels!["app.kubernetes.io/instance"] = "other";
      },
      (claim: Resource) => {
        claim.metadata.annotations!["openclaw.dev/archive-location-id"] = "other";
      },
      (claim: Resource) => {
        claim.spec.resources.requests.storage = "2Gi";
      },
    ]) {
      const changed = structuredClone(retained);
      mutate(changed);
      await assert.rejects(
        upgradeWithLookup(undefined, changed, saved),
        /retained archive claim|retained archive location/,
      );
    }
  }
  const fractional = structuredClone(retained);
  fractional.spec.resources.requests.storage = "1536Mi";
  await upgradeWithLookup(undefined, fractional, {
    "auditArchive.enabled": true,
    "auditArchive.locationId": "custom-archive",
    "auditArchive.size": "1.5Gi",
  });
  const large = structuredClone(retained);
  large.spec.resources.requests.storage = "9007199254740992";
  await assert.rejects(
    upgradeWithLookup(undefined, large, {
      "auditArchive.enabled": true,
      "auditArchive.locationId": "custom-archive",
      "auditArchive.size": "9007199254740993",
    }),
    /retained archive claim/,
  );
});

test("Argo bootstrap and verify auto renders stay within the supplied AppProject", async () => {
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
    assert.equal(archiveJob(resources), undefined);
    assert.ok(
      !resources.some((resource) => resource.metadata.name === "openclaw-enterprise-audit-archive"),
    );
    for (const resource of resources) {
      const group = resource.apiVersion.includes("/") ? resource.apiVersion.split("/")[0] : "";
      assert.ok(
        allowed.some((rule) => rule.group === group && rule.kind === resource.kind),
        `AppProject does not permit ${group}/${resource.kind}`,
      );
    }
    await assert.rejects(
      renderProductionChart({ ...values, "auditArchive.enabled": true }),
      /not supported.*Argo CD/,
    );
  }
});

test("archive status rejects non-string enum values", async (t) => {
  const server = createServer((_request, reply) =>
    reply.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        state: ["available"],
        locationId: "primary",
        availableBytes: 1,
        totalBytes: 2,
      }),
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => close(server));
  assert.partialDeepStrictEqual(
    await fetchArchiveStatus(
      `http://127.0.0.1:${port(server)}/internal/audit-archive/status`,
      "primary",
    ),
    {
      state: "unavailable",
      locationId: "primary",
      availableBytes: null,
      totalBytes: null,
    },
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
