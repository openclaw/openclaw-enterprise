import assert from "node:assert/strict";
import { test } from "node:test";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { requireConfiguration } from "../../packages/contracts/src/index.ts";
import { chartTooling } from "../helpers/production-chart.ts";
import {
  arrayAt,
  computeConfiguration,
  profileDriverConfiguration,
  helmSkip,
  helmTemplate,
  loadYaml,
  objectAt,
  propertyAt,
  readJson,
  renderCli,
} from "./profile-renderer-fixture.ts";

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);

type PublicGithubRead = { enabled: true; clusterIP: string; upstreamCidrs: string[] };

function codexInput(publicGithubRead?: PublicGithubRead) {
  return {
    controlPlane: {
      releaseName: "oce",
      namespace: "openclaw-system",
      clusterName: "profile-qualification",
      controllerImage: `registry.example.invalid/openclaw-enterprise/controller@sha256:${digestA}`,
      authBaseUrl: "https://console.oce.example.internal",
      adminEmail: "admin@example.invalid",
      bootstrapCredentialsSecretName: "occ-bootstrap-credentials",
      apiClients: [{ namespace: "operator-tools", podLabels: { app: "occ-operator" } }],
      databaseCidrs: ["192.0.2.10/32"],
      clusterCidrs: ["192.0.2.11/32"],
      dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      gatewayClassName: "eg",
      gatewayApiKeySecretName: "occ-private-gateway-key",
      agentNativeAdminDomain: "agents.oce.example.internal",
      gatewayTrustedProxyCidrs: ["192.0.2.12/32"],
      pluginStatusProxySourceCidrs: ["192.0.2.13/32"],
      nodeSelector: { "oce-role": "control" },
      metrics: {
        scraperNamespaceLabels: { name: "monitoring" },
        scraperPodLabels: { app: "prometheus" },
      },
    },
    runtime: {
      image: `registry.example.invalid/openclaw-enterprise/runtime@sha256:${digestB}`,
      gatewayStorageClassName: "occ-gateway-rwo",
      nodeSelector: { "oce-role": "agents" },
      gatewayNodeSelector: { "oce-role": "control" },
      transportSecretPrefix: "openclaw-agent-transport",
      codexSeccompProfile: "profiles/codex.json",
    },
    channels: {
      managedEgress: true,
      excludedCidrs: ["10.0.0.0/8", "192.0.2.11/32"],
    },
    codex: {},
    ...(publicGithubRead === undefined ? {} : { publicGithubRead }),
  };
}

function resourceOfKind(objects: readonly Record<string, unknown>[], kind: string) {
  const resource = objects.find((object) => object.kind === kind);
  assert.ok(resource, `expected a ${kind} for the public GitHub reader`);
  return resource;
}

const clusterIP = "10.43.0.19";
const upstreamCidr = "192.0.2.20/32";

function renderPublicReaderProfile() {
  const output = renderCli(
    "codex",
    codexInput({ enabled: true, clusterIP, upstreamCidrs: [upstreamCidr] }),
  );
  const compute = requireConfiguration(
    KubernetesComputeDriver,
    profileDriverConfiguration(computeConfiguration(output.installation)),
  );
  const peer = compute.network?.publicGithubRead;
  assert.ok(peer);
  return { output, peer };
}

test("Codex profile admits the public GitHub reader only when selected", () => {
  const { output, peer } = renderPublicReaderProfile();
  assert.equal(peer.address, clusterIP);
  assert.match(output.values, /publicGithubRead:\n {2}enabled: true/);
  assert.doesNotMatch(output.installation, /repositoryCredentials:|registryPath:|controlSocket:/);

  const ordinary = renderCli("codex", codexInput());
  assert.equal(
    propertyAt(computeConfiguration(ordinary.installation), "network", "publicGithubRead"),
    undefined,
  );
});

test(
  "Codex profile pairs tokenless public GitHub reader and the revision's exact network peer",
  { skip: helmSkip },
  () => {
    const { output, peer } = renderPublicReaderProfile();
    const name = "openclaw-enterprise-public-github-read";
    const objects = helmTemplate(output)
      .split(/\n---\n/)
      .map(loadYaml)
      .filter((document) => document !== null && document !== undefined)
      // loadYaml returns Kubernetes SDK model instances; compare plain manifest data.
      .map((document): unknown => JSON.parse(JSON.stringify(document)))
      .map((document) => objectAt(document))
      .filter(
        (document) =>
          document.metadata !== undefined && propertyAt(document, "metadata", "name") === name,
      );
    const reader = objectAt(resourceOfKind(objects, "Deployment"), "spec", "template");
    const service = objectAt(resourceOfKind(objects, "Service"), "spec");
    const policy = objectAt(resourceOfKind(objects, "NetworkPolicy"), "spec");
    assert.equal(service.clusterIP, clusterIP);
    assert.equal(service.type, "ClusterIP");
    const readerLabels = objectAt(reader, "metadata", "labels");
    assert.deepEqual(service.selector, readerLabels);
    assert.deepEqual(propertyAt(policy, "podSelector", "matchLabels"), service.selector);
    for (const [key, label] of Object.entries(peer.podLabels)) {
      assert.equal(readerLabels[key], label, "the Agent peer must select the actual reader");
    }
    assert.equal(propertyAt(reader, "spec", "automountServiceAccountToken"), false);
    assert.equal(propertyAt(reader, "spec", "volumes"), undefined);
    assert.equal(
      propertyAt(
        arrayAt(reader, "spec", "containers")[0],
        "securityContext",
        "readOnlyRootFilesystem",
      ),
      true,
    );
    assert.deepEqual(propertyAt(arrayAt(policy, "egress").at(-1), "to"), [
      { ipBlock: { cidr: upstreamCidr } },
    ]);
    assert.deepEqual(propertyAt(arrayAt(policy, "ingress")[0], "ports"), [
      { port: 8080, protocol: "TCP" },
    ]);
    const ordinary = renderCli("codex", codexInput());
    assert.ok(
      !helmTemplate(ordinary).includes(name),
      "the reader must not be installed by default",
    );
  },
);

test("reader fixture waits for a current ready endpoint owned by its Service", async (t) => {
  const tooling = await chartTooling();
  if (typeof tooling.skip === "string") {
    t.skip(tooling.skip);
    return;
  }
  const { installPublicGithubReadFixture } = await import("../helpers/public-github-read-k3d.ts");
  const serviceUid = "reader-service-uid";
  const podUid = "reader-pod-uid";
  let selector: Record<string, unknown> | undefined;
  let sliceReads = 0;
  const slice = (ownerUid: string, targetUid: string, endpoints = true) => ({
    metadata: { ownerReferences: [{ kind: "Service", uid: ownerUid }] },
    endpoints: endpoints
      ? [{ conditions: { ready: true }, targetRef: { kind: "Pod", uid: targetUid } }]
      : [],
  });
  const observations = [
    [],
    [slice(serviceUid, podUid, false)],
    [slice(serviceUid, "other-pod")],
    [slice("other-service", podUid)],
    [slice(serviceUid, podUid)],
  ];
  const applyManifest = async (raw: string) => {
    const manifest = objectAt(readJson(raw));
    if (manifest.kind === "Service") {
      assert.equal(
        propertyAt(manifest, "spec", "selector"),
        undefined,
        "reservation must not add a stale selector",
      );
    } else {
      const service = resourceOfKind(
        arrayAt(manifest, "items").map((item) => objectAt(item)),
        "Service",
      );
      selector = objectAt(service, "spec", "selector");
    }
  };
  const kubectl = async (...args: string[]) => {
    if (args[0] === "rollout") {
      return "";
    }
    if (args[1] === "service") {
      return JSON.stringify({
        metadata: { uid: serviceUid },
        spec: { clusterIP: "10.43.0.19", ...(selector && { selector }) },
      });
    }
    if (args[1] === "pods") {
      return JSON.stringify({
        items: [
          {
            metadata: { uid: podUid },
            status: { conditions: [{ type: "Ready", status: "True" }] },
          },
        ],
      });
    }
    if (args[1] === "endpointslices") {
      const items = observations[sliceReads++];
      assert.ok(items, "fixture read beyond the endpoint observation sequence");
      return JSON.stringify({ items });
    }
    throw new Error(`unexpected kubectl operation ${args[0]} ${args[1]}`);
  };
  const waitFor = async (_description: string, observe: () => Promise<boolean>) => {
    for (let i = 0; i < observations.length; i++) {
      if (await observe()) {
        return;
      }
    }
    throw new Error("reader endpoint remained unavailable");
  };
  const reader = await installPublicGithubReadFixture({
    namespace: "oce-system",
    controllerImage: `registry.example.invalid/controller@sha256:${digestA}`,
    kubectl,
    applyManifest,
    waitFor,
  });
  assert.equal(sliceReads, observations.length);
  assert.deepEqual(reader.peer.podLabels, selector);
  assert.equal(reader.peer.address, "10.43.0.19");
});
