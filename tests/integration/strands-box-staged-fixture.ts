import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import type { TestContext } from "node:test";

import {
  KubernetesObjectApi,
  PatchStrategy,
  type KubernetesObject,
  type V1ConfigMap,
  type V1Deployment,
  type V1Pod,
  type V1PodTemplateSpec,
  type V1Secret,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ObjectSerializer } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/serializer.js";
import {
  createKubernetesClientConfiguration,
  createKubernetesObjectClient,
} from "../../apps/controller/src/drivers/kubernetes/client.ts";
import type {
  AgentRevision,
  CredentialDeploymentContext,
} from "../../packages/contracts/src/index.ts";
import { asRecord, sha256Hex } from "../../packages/utils/src/index.ts";
import { recordingApiServer, writeKubeconfig } from "../conformance/kubernetes-client-fixture.ts";
import {
  createDedicatedDeployEnrollmentFixture,
  createDedicatedDeployKubernetesFixture,
} from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { tlsPinnedWorkspaceSetupCode } from "../fixtures/kubernetes-provider-endpoint.mjs";
import type { loadInstallationFile } from "../helpers/installation-file.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import type { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import type { FixtureDriver } from "../helpers/kubernetes-workspace-setup.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { callbackGate } from "../helpers/wait-for.ts";

type DispatchWrite = NonNullable<CredentialDeploymentContext["dispatchStagedWrite"]>;
type InstalledRuntime = NonNullable<Awaited<ReturnType<typeof loadInstallationFile>>>;
type SecretCore = ReturnType<typeof useInstallationSecretDriver>["core"];

function matchLabels(labelSelector?: string) {
  const requirements = (labelSelector ? labelSelector.split(",") : []).map((term) => {
    assert.match(term, /^[\w./-]+=[\w.-]*$/u, "expected a label equality");
    const [key, value] = term.split("=");
    return [key!, value!] as const;
  });
  return (labels: unknown) =>
    requirements.every(([key, value]) => asRecord(labels)?.[key] === value);
}

async function generateBoxPeerTls(
  t: TestContext,
  podUid: string,
  harnessName: string,
  kubernetesNamespace: string,
) {
  const directory = await temporaryDirectory(t, "oce-box-peer-");
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "peer.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${podUid}`,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      `subjectAltName=DNS:localhost,DNS:${harnessName}.${kubernetesNamespace}.svc,DNS:${harnessName}-status.${kubernetesNamespace}.svc`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath), cert: readFileSync(certPath, "utf8") };
}

function deserializeStoredObject<T extends KubernetesObject>(object: T): T {
  const copy = structuredClone(object);
  if (copy.kind === "NetworkPolicy" || copy.kind === "ConfigMap") {
    return ObjectSerializer.deserialize(copy, `V1${copy.kind}`) as T;
  }
  return copy;
}

async function startStockBoxReadinessListener(
  t: TestContext,
  options: {
    tls: { key: Buffer; cert: string };
    revisionId: string;
    dedicatedKey: boolean;
    heldStartup: boolean;
    harnessName: string;
    kubernetesNamespace: string;
    challenge: string;
    holdReadiness: boolean;
    transport: ReturnType<typeof createDedicatedDeployKubernetesFixture>;
    core: SecretCore;
  },
) {
  const { tls, revisionId, harnessName, kubernetesNamespace, challenge, transport, core } = options;
  return listen(
    t,
    createServer(tls, async (req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.url, `/revisions/${revisionId}/readiness`);
      const config = transport.objects.get(transport.key("ConfigMap", harnessName)) as
        V1ConfigMap | undefined;
      if (options.dedicatedKey) {
        // Dedicated-key launches carry a verifier instead of a staged transport reference.
        assert.ok(config?.data?.["workload.json"]);
        const workload = JSON.parse(config.data["workload.json"]) as { transportHash: string };
        const bearer = req.headers.authorization?.match(/^Bearer (.+)$/u)?.[1];
        assert.ok(bearer && sha256Hex(bearer) === workload.transportHash);
        res.end(
          JSON.stringify(
            options.heldStartup
              ? {
                  state: "failed",
                  runtimeFailure: {
                    component: "agent",
                    check: "gateway-state-lock",
                    checkedAt: new Date().toISOString(),
                    code: "UNAVAILABLE",
                  },
                }
              : { state: "serving" },
          ),
        );
        return;
      }
      assert.ok(config?.data?.transportRef);
      const tokenRef = JSON.parse(config.data.transportRef) as { name: string; key: string };
      const transportSecret =
        (transport.objects.get(transport.key("Secret", tokenRef.name)) as V1Secret | undefined) ??
        (await core
          .readNamespacedSecret({ name: tokenRef.name, namespace: kubernetesNamespace })
          .catch(() => undefined));
      const transportToken = Buffer.from(
        transportSecret?.data?.[tokenRef.key] ?? "",
        "base64",
      ).toString("utf8");
      assert.equal(req.headers.authorization, `Bearer ${transportToken}`);

      const materialSecret = transport.objects.get(
        transport.key("Secret", `${harnessName}-material`),
      ) as V1Secret | undefined;
      if (options.holdReadiness || !materialSecret?.data?.["material.json"]) {
        res.end(JSON.stringify({ state: "starting" }));
        return;
      }
      const parsed = JSON.parse(
        Buffer.from(materialSecret.data["material.json"], "base64").toString("utf8"),
      ) as {
        proofKey: string;
        deliveries: Array<{
          sourceId: string;
          version: string;
          value: string;
          expiresAt?: string;
        }>;
      };
      const staticDeliveries = parsed.deliveries.filter((entry) => entry.expiresAt === undefined);
      const proofHmac = createHmac("sha256", Buffer.from(parsed.proofKey, "hex")).update(challenge);
      if (staticDeliveries.length === 1) {
        proofHmac.update(staticDeliveries[0]!.value);
      } else {
        for (const entry of staticDeliveries) {
          proofHmac.update("\0").update(entry.sourceId).update("\0").update(entry.value);
        }
      }
      const materialProof = proofHmac.digest("hex");
      const versions = Object.fromEntries(
        parsed.deliveries.map((entry) => [entry.sourceId, entry.version]),
      );
      const released = transport.objects.has(transport.key("ConfigMap", `${harnessName}-release`));
      res.end(
        JSON.stringify({
          state: released ? "serving" : "starting",
          staged: {
            challenge,
            materialProof,
            released,
            versions,
            policyHash: sha256Hex(config.data["policy.dw"]!),
            configHash: sha256Hex(config.data["box.toml"]!),
          },
        }),
      );
    }),
  );
}

/**
 * Let the Worker prepare a Strands workload against an in-memory Kubernetes transport.
 * Staged bindings also simulate a running Pod and its TLS-pinned readiness listener.
 */
export async function attachStagedBoxKubernetesHarness(
  t: TestContext,
  options: {
    box: InstalledRuntime;
    namespaceId: string;
    kubernetesNamespace: string;
    namespaceObject: { metadata: Record<string, unknown>; status?: Record<string, unknown> };
    placedNamespace: { id: string; name: string; status: "ready"; createdAt: string };
    agentId: string;
    revision: Readonly<AgentRevision>;
    holdReadiness?: boolean;
    placement?: {
      version: { getCode(): Promise<{ gitVersion: string }> };
      readNamespace: SecretCore["readNamespace"];
    };
    retainedObjects?: ReturnType<typeof createDedicatedDeployKubernetesFixture>["objects"];
    retainedPods?: V1Pod[];
    heldStartup?: boolean;
    gatewayHostname?: string;
    core: SecretCore;
  },
) {
  const {
    box,
    namespaceId,
    kubernetesNamespace,
    namespaceObject,
    placedNamespace,
    agentId,
    revision,
    core,
  } = options;
  assert.ok(box.sandboxDriver);
  const harnessName = box.sandboxDriver.harnessResource!({
    namespace: placedNamespace,
    revision,
  }).resourceName;
  const gatewayName = `gateway-${digest(agentId)}`;
  const podUid = randomUUID();
  const model = revision.credentialDeployment?.bindings.find(
    ({ consumer }) => consumer.kind === "model",
  );
  const dedicatedKey =
    revision.harnessAuth.method === "credential_source" &&
    revision.harnessAuth.startup?.delivery === "interceptor";
  const tls =
    model || dedicatedKey
      ? await generateBoxPeerTls(t, podUid, harnessName, kubernetesNamespace)
      : undefined;

  const { state: nodeState, nodeEnrollment } = createDedicatedDeployEnrollmentFixture();
  nodeState.gatewayAppliesBinding = true;
  const setupUrl = `wss://${options.gatewayHostname ?? "agents.example.test"}/namespaces/${namespaceId}/agents/${agentId}/node`;
  nodeEnrollment.createSetup = async () => {
    nodeState.setupCalls += 1;
    return {
      setupId: `setup-${digest(agentId)}`,
      setupCode: tlsPinnedWorkspaceSetupCode(setupUrl, Date.now() + 600_000),
      expiresAtMs: Date.now() + 600_000,
    };
  };

  const transport = createDedicatedDeployKubernetesFixture(
    {
      namespace: kubernetesNamespace,
      gatewayName,
      state: nodeState,
      revision,
      sandboxDriver: box.sandboxDriver,
      clock: undefined,
    },
    (save) => {
      if (options.retainedObjects) {
        for (const object of options.retainedObjects.values()) {
          save(object);
        }
        return;
      }
      save({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: namespaceObject.metadata as { name: string; [field: string]: unknown },
        status: namespaceObject.status,
      });
      for (const policy of (box.computeDriver as unknown as FixtureDriver).networkPolicies(
        { namespaceId },
        { name: kubernetesNamespace, plane: "control" },
      )) {
        save({ ...policy, metadata: { ...policy.metadata } });
      }
    },
  );

  const pods: V1Pod[] = [];
  const listedPods = () => [...(options.retainedPods ?? []), ...pods];
  let orphan: { listedUid?: string; removed: ReturnType<typeof callbackGate<void>> } | undefined;
  const objectKey = (ref: KubernetesObject) =>
    transport.key(ref.kind!, ref.metadata!.name!, ref.metadata!.namespace ?? kubernetesNamespace);
  const deployments: V1Deployment[] = [];
  let materialCreates = 0;
  let releaseCreates = 0;
  const objects = Object.assign(Object.create(KubernetesObjectApi.prototype), {
    async read(ref: KubernetesObject) {
      // The Box observer and Compute must see the same live, cluster-scoped tenant.
      if (options.placement && ref.kind === "Namespace") {
        assert.equal(ref.metadata?.namespace, undefined);
        assert.ok(ref.metadata?.name);
        return {
          apiVersion: "v1",
          kind: "Namespace",
          ...(await options.placement.readNamespace({ name: ref.metadata.name })),
        };
      }
      const stored = transport.objects.get(objectKey(ref));
      if (!stored) {
        if (ref.kind === "Secret" && ref.metadata?.name) {
          return core.readNamespacedSecret({
            name: ref.metadata.name,
            namespace: ref.metadata.namespace ?? kubernetesNamespace,
          });
        }
        throw Object.assign(new Error("not found"), { statusCode: 404, code: 404 });
      }
      return deserializeStoredObject(stored);
    },
    createAtDispatch(ref: KubernetesObject, dispatch: DispatchWrite) {
      return dispatch(() => this.create(ref));
    },
    async create(ref: KubernetesObject) {
      if (options.placement && ref.kind === "Deployment") {
        deployments.push(structuredClone(ref));
      }
      if (ref.kind === "Secret" && ref.metadata?.name === `${harnessName}-material`) {
        materialCreates++;
      }
      if (ref.kind === "ConfigMap" && ref.metadata?.name === `${harnessName}-release`) {
        releaseCreates++;
      }
      const key = objectKey(ref);
      assert.equal(transport.objects.has(key), false, `duplicate ${key}`);
      const serialized =
        ref.kind === "NetworkPolicy"
          ? JSON.parse(JSON.stringify(ObjectSerializer.serialize(ref, "V1NetworkPolicy")))
          : structuredClone(ref);
      const created = {
        ...serialized,
        metadata: {
          ...serialized.metadata,
          namespace: serialized.metadata?.namespace ?? kubernetesNamespace,
          uid: randomUUID(),
          resourceVersion: "1",
        },
      };
      transport.objects.set(key, created);
      if (tls && created.kind === "Deployment" && created.metadata.name === harnessName) {
        if (dedicatedKey) {
          // There is no staged release to wait for before the workspace node can pair.
          nodeState.connected = true;
        }
        const rsName = `${harnessName}-rs`;
        const rsUid = randomUUID();
        transport.save({
          apiVersion: "apps/v1",
          kind: "ReplicaSet",
          metadata: {
            name: rsName,
            namespace: kubernetesNamespace,
            uid: rsUid,
            ownerReferences: [
              {
                apiVersion: "apps/v1",
                kind: "Deployment",
                name: harnessName,
                uid: created.metadata.uid,
                controller: true,
              },
            ],
          },
        });
        const startedAt = new Date();
        pods.splice(0, pods.length, {
          apiVersion: "v1",
          kind: "Pod",
          metadata: {
            name: `${harnessName}-pod`,
            namespace: kubernetesNamespace,
            uid: podUid,
            labels: structuredClone(
              (created as V1Deployment).spec?.template?.metadata?.labels ?? {},
            ),
            ownerReferences: [
              {
                apiVersion: "apps/v1",
                kind: "ReplicaSet",
                name: rsName,
                uid: rsUid,
                controller: true,
              },
            ],
          },
          status: {
            phase: "Running",
            conditions: [{ type: "Ready", status: "True" }],
            initContainerStatuses: [
              {
                name: "initialize-listener",
                image: "oce-init",
                imageID: "oce-init",
                ready: true,
                restartCount: 0,
                state: { terminated: { exitCode: 0, message: tls.cert } },
              },
            ],
            containerStatuses: ["agent", "box-workload"].map((name) => ({
              name,
              image: `oce-${name}`,
              imageID: `oce-${name}`,
              ready: true,
              restartCount: 0,
              state: { running: { startedAt } },
            })),
          },
        });
      }
      if (created.kind === "ConfigMap" && created.metadata.name === `${harnessName}-release`) {
        nodeState.connected = true;
      }
      return deserializeStoredObject(created);
    },
    async patch(...[ref, , , , , strategy]: Parameters<KubernetesObjectApi["patch"]>) {
      const key = objectKey(ref);
      const previous = transport.objects.get(key);
      if (
        previous &&
        ref.metadata?.resourceVersion !== undefined &&
        previous.metadata?.resourceVersion !== ref.metadata.resourceVersion
      ) {
        throw Object.assign(new Error("conflict"), { statusCode: 409, code: 409 });
      }
      const prevMeta: Record<string, unknown> = previous?.metadata ?? {};
      const nextMeta = structuredClone(ref.metadata ?? {});
      const update = structuredClone(ref);
      if (ref.kind === "NetworkPolicy") {
        // The merge patch replaces egress while retaining ingress and the Pod selector.
        assert.equal(strategy, PatchStrategy.MergePatch);
        assert.ok(previous && "spec" in previous && "spec" in update);
        update.spec = { ...asRecord(previous.spec), ...asRecord(update.spec) };
      }
      const patched = {
        ...previous,
        ...update,
        apiVersion: ref.apiVersion ?? previous?.apiVersion ?? "v1",
        kind: ref.kind ?? previous?.kind ?? "Secret",
        metadata: {
          ...prevMeta,
          ...nextMeta,
          name: ref.metadata?.name ?? String(prevMeta.name ?? ""),
          namespace: ref.metadata?.namespace ?? String(prevMeta.namespace ?? kubernetesNamespace),
          uid: typeof prevMeta.uid === "string" ? prevMeta.uid : randomUUID(),
          resourceVersion: String(Number(prevMeta.resourceVersion ?? "0") + 1),
        },
        ...(previous && "data" in previous && "data" in ref
          ? {
              data: {
                ...(asRecord((previous as V1Secret).data) ?? {}),
                ...(asRecord((ref as V1Secret).data) ?? {}),
              },
            }
          : {}),
      };
      transport.objects.set(key, patched);
      return deserializeStoredObject(patched as KubernetesObject);
    },
    async list(...args: Parameters<KubernetesObjectApi["list"]>) {
      const [, kind, namespace, , , , fieldSelector, labelSelector] = args;
      assert.ok(!fieldSelector, "unsupported field selector");
      const matches = matchLabels(labelSelector);
      const pod = kind === "Pod" && !labelSelector ? pods[0]?.metadata : undefined;
      if (orphan && pod?.deletionTimestamp && pod.namespace === namespace) {
        // Return the orphan on the first list. Hold only a retry while the test inspects Stop.
        if (orphan.listedUid) {
          await orphan.removed.reached();
        } else {
          assert.ok(pod.uid);
          orphan.listedUid = pod.uid;
        }
      }
      const items = kind === "Pod" ? listedPods() : [...transport.objects.values()];
      return {
        items: items
          .filter((item) => {
            return (
              item.kind === kind &&
              (namespace === undefined || item.metadata?.namespace === namespace) &&
              matches(item.metadata?.labels)
            );
          })
          .map((item) => structuredClone(item)),
      };
    },
    async delete(ref: KubernetesObject) {
      transport.objects.delete(objectKey(ref));
      if (ref.kind === "Deployment" && ref.metadata?.name === harnessName) {
        if (orphan) {
          const pod = pods[0]!.metadata!;
          assert.equal(pod.uid, podUid);
          pod.deletionTimestamp = new Date();
          pod.labels = {};
        } else {
          pods.length = 0;
        }
      } else if (ref.kind === "Deployment" && ref.metadata?.name && options.retainedPods) {
        const index = options.retainedPods.findIndex(
          (pod) => pod.metadata?.name === `${ref.metadata!.name}-pod`,
        );
        if (index !== -1) {
          options.retainedPods.splice(index, 1);
        }
      }
    },
  });

  const readinessPort = tls
    ? await startStockBoxReadinessListener(t, {
        tls,
        revisionId: revision.id,
        dedicatedKey,
        heldStartup: options.heldStartup === true,
        holdReadiness: options.holdReadiness === true,
        harnessName,
        kubernetesNamespace,
        challenge: "a".repeat(64),
        transport,
        core,
      })
    : undefined;

  // Keep the first start even if a later nudge or replacement fixes a missing binding.
  let firstGatewayStart: (() => "pod-spec" | { atStart: unknown; current: unknown }) | undefined;
  function startGateway(template: V1PodTemplateSpec) {
    const gateway = template.spec?.containers.find(({ name }) => name === "gateway");
    assert.ok(gateway);
    const env = (key: string) => gateway.env?.find(({ name }) => name === key)?.value;
    const path = env("OPENCLAW_WORKSPACE_NODE_PATH");
    nodeState.gatewayWorkspaceNodeId = undefined;
    if (!path) {
      firstGatewayStart ??= () => "pod-spec";
      return;
    }

    assert.equal(env("OPENCLAW_AGENT_REVISION_ID"), revision.id);
    assert.equal(env("OPENCLAW_WORKSPACE_NODE_ID"), undefined);
    // Follow the actual read-only projection. A detached ConfigMap cannot supply the node.
    const labels = template.metadata?.labels;
    assert.equal(labels?.["openclaw.dev/agent"], agentId);
    assert.equal(labels?.["openclaw.dev/revision"], revision.id);
    const mount = gateway.volumeMounts?.find(({ mountPath }) => path.startsWith(`${mountPath}/`));
    assert.ok(mount?.readOnly && !mount.subPath && !mount.subPathExpr);
    const source = template.spec?.volumes?.find(({ name }) => name === mount.name)?.configMap;
    const item = source?.items?.find((entry) => join(mount.mountPath, entry.path) === path);
    assert.ok(source?.name && item);
    const key = transport.key("ConfigMap", source.name);
    const readBinding = () => {
      const map = transport.objects.get(key) as V1ConfigMap | undefined;
      if (!map) {
        assert.equal(source.optional, true, "Gateway must start before first pairing");
        return undefined;
      }
      assert.equal(map.metadata?.labels?.["openclaw.dev/namespace"], namespaceId);
      assert.equal(map.metadata?.labels?.["openclaw.dev/agent"], agentId);
      const document = map.data?.[item.key];
      return document === undefined ? undefined : JSON.parse(document);
    };
    const binding = readBinding();
    firstGatewayStart ??= () => ({ atStart: binding, current: readBinding() });
    const record = asRecord(binding);
    if (record?.revisionId === revision.id && nodeState.gatewayAppliesBinding) {
      nodeState.gatewayWorkspaceNodeId = record.deviceId;
    }
  }

  // Observe both Kubernetes APIs before a failed write or cleanup can disappear
  // from the object inventory. Record method names only.
  const writes: string[] = [];
  const misplacedSecretWrites: string[] = [];
  if (options.placement) {
    const record = (api: Record<string, (...args: never[]) => unknown>) => {
      for (const [name, send] of Object.entries(api)) {
        if (/^(create|patch|replace|delete)/u.test(name)) {
          api[name] = (...args) => {
            writes.push(name);
            // This fixture stores by body metadata. Also check the SDK request destination.
            if (
              name.endsWith("NamespacedSecret") &&
              asRecord(args[0])?.namespace !== kubernetesNamespace
            ) {
              misplacedSecretWrites.push(name);
            }
            return send.apply(api, args);
          };
        }
      }
    };
    record(transport.clients.core);
    record(transport.clients.apps);
    record(transport.clients.networking);
    record(objects);
  }

  type DeploymentWrite = NonNullable<typeof transport.clients.apps.createNamespacedDeployment>;
  const wrapGatewayWrite =
    (fn: DeploymentWrite): DeploymentWrite =>
    async (request, opts) => {
      const starts = transport.templates.length;
      const pending = fn(request, opts);
      // The transport records the template synchronously. Capture the mount before
      // yielding, while a concurrent ConfigMap write cannot change what started.
      const start = transport.templates[starts];
      if (start?.name === gatewayName) {
        startGateway(start.template as V1PodTemplateSpec);
      }
      const written = await pending;
      if (request.body.metadata.name === gatewayName) {
        transport.markReady(gatewayName);
      }
      return written;
    };

  assert.ok(
    Reflect.set(
      box.computeDriver,
      "apiClients",
      Promise.resolve({
        ...transport.clients,
        core: {
          ...transport.clients.core,
          listNamespace: core.listNamespace.bind(core),
          ...(options.placement && { readNamespace: options.placement.readNamespace }),
          async readNamespacedSecret(request: { name: string; namespace: string }) {
            return transport.clients.core.readNamespacedSecret!(request).catch(() =>
              core.readNamespacedSecret(request),
            );
          },
          async listNamespacedPod(request: { labelSelector?: string; namespace: string }) {
            const matches = matchLabels(request.labelSelector);
            const selected = listedPods().filter(
              (pod) =>
                pod.metadata?.namespace === request.namespace && matches(pod.metadata?.labels),
            );
            const gateway = transport.objects.get(
              transport.key("Deployment", gatewayName, request.namespace),
            ) as V1Deployment | undefined;
            const labels = gateway?.spec?.template?.metadata?.labels;
            if (!gateway || !matches(labels)) {
              return { items: structuredClone(selected) };
            }
            // The shared transport builds Gateway status but echoes the selector as labels.
            const { items } = await transport.clients.core.listNamespacedPod!({
              namespace: request.namespace,
              labelSelector: "openclaw.dev/workload-role=gateway",
            });
            return {
              items: [
                ...structuredClone(selected),
                ...items.map((pod) => ({
                  ...pod,
                  metadata: { ...pod.metadata, labels: structuredClone(labels) },
                })),
              ],
            };
          },
        },
        apps: {
          ...transport.clients.apps,
          createNamespacedDeployment: wrapGatewayWrite(
            transport.clients.apps.createNamespacedDeployment!,
          ),
          patchNamespacedDeployment: wrapGatewayWrite(
            transport.clients.apps.patchNamespacedDeployment!,
          ),
          replaceNamespacedDeployment: wrapGatewayWrite(
            transport.clients.apps.replaceNamespacedDeployment!,
          ),
          async listNamespacedDeployment() {
            return {
              items: [...transport.objects.values()].filter((item) => item.kind === "Deployment"),
            };
          },
        },
        objects,
        version: options.placement?.version ?? {
          async getCode() {
            return { gitVersion: "v1.35.9+k3s1" };
          },
        },
      }),
    ),
  );
  assert.ok(Reflect.set(box.computeDriver, "nodeEnrollment", nodeEnrollment));
  const serviceAddress = Reflect.get(box.sandboxDriver, "harnessServiceAddress").bind(
    box.sandboxDriver,
  );
  Object.assign(box.sandboxDriver, {
    observer: Promise.resolve(objects),
    harnessServiceAddress: async (context: unknown, diagnostic: boolean, retainedPort?: number) => {
      const address: string = await serviceAddress(context, diagnostic, retainedPort);
      return diagnostic && readinessPort ? `localhost:${readinessPort}` : address;
    },
  });

  return {
    gatewayName,
    harnessName,
    podUid,
    holdPodOnDelete() {
      const removed = callbackGate("the orphaned Box Pod to disappear");
      orphan = { removed };
      return {
        listedUid: () => orphan?.listedUid,
        release() {
          if (pods[0]?.metadata?.uid === podUid) {
            pods.length = 0;
          }
          orphan = undefined;
          removed.resolve();
        },
      };
    },
    // Send the selected write through the real SDK and store it at the HTTPS peer.
    // Drop only the material reply to keep exercising reconciliation by readback.
    async observeStagedCreate(
      during: "sdk-auth" | "stored" | "release-auth",
      change: () => Promise<void>,
      onSdkStart?: () => void,
    ) {
      const release = during === "release-auth";
      const kind = release ? "ConfigMap" : "Secret";
      const name = harnessName + (release ? "-release" : "-material");
      const collection = release ? "configmaps" : "secrets";
      const directory = await temporaryDirectory(t, "box-staged-");
      const posts: string[] = [];
      const create = objects.create.bind(objects);
      const api = await recordingApiServer(t, directory, (request, response) => {
        if (request.method === "POST") {
          assert.equal(request.headers.authorization, "Bearer fixture-token");
          posts.push(request.url!);
          void json(request)
            .then(async (body) => {
              const object = body as KubernetesObject;
              assert.equal(object.kind, kind);
              assert.equal(object.metadata?.name, name);
              assert.equal(object.metadata?.namespace, kubernetesNamespace);
              const stored = await create(object);
              if (during === "stored") {
                await change();
              }
              return stored;
            })
            .then(
              (stored) => {
                if (release) {
                  response.writeHead(201, { "content-type": "application/json" });
                  response.end(JSON.stringify(stored));
                } else {
                  response.destroy();
                }
              },
              (error: Error) => response.destroy(error),
            );
          return;
        }
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            kind: "APIResourceList",
            apiVersion: "v1",
            groupVersion: "v1",
            resources: [
              {
                name: collection,
                singularName: "",
                namespaced: true,
                kind,
                verbs: ["create"],
              },
            ],
          }),
        );
      });
      const { sdk, clientConfiguration, kubeConfig } = await createKubernetesClientConfiguration(
        await writeKubeconfig(directory, api, "fixture-token"),
        (message) => new Error(message),
      );
      const authenticate = kubeConfig.applySecurityAuthentication.bind(kubeConfig);
      t.mock.method(
        kubeConfig,
        "applySecurityAuthentication",
        async (...args: Parameters<typeof authenticate>) => {
          await authenticate(...args);
          if (args[0].getHttpMethod().toString() === "POST" && during !== "stored") {
            assert.equal(
              new URL(args[0].getUrl()).pathname,
              `/api/v1/namespaces/${kubernetesNamespace}/${collection}`,
            );
            assert.ok(
              Object.entries(args[0].getHeaders()).some(
                ([key, value]) =>
                  key.toLowerCase() === "authorization" && value === "Bearer fixture-token",
              ),
              "the selected POST must already be authenticated",
            );
            const body = args[0].getBody();
            assert.ok(typeof body === "string");
            const prepared = JSON.parse(body) as KubernetesObject;
            assert.equal(prepared.kind, kind);
            assert.equal(prepared.metadata?.name, name);
            assert.equal(prepared.metadata?.namespace, kubernetesNamespace);
            assert.equal(prepared.metadata?.ownerReferences?.[0]?.uid, podUid);
            await change();
          }
        },
      );
      const client = createKubernetesObjectClient(sdk, clientConfiguration);
      const guarded = objects.createAtDispatch.bind(objects);
      t.mock.method(
        objects,
        "createAtDispatch",
        (ref: KubernetesObject, dispatch: DispatchWrite) => {
          if (
            ref.kind === kind &&
            ref.metadata?.name === name &&
            ref.metadata.namespace === kubernetesNamespace
          ) {
            onSdkStart?.();
            return client.createAtDispatch(structuredClone(ref), dispatch);
          }
          return guarded(ref, dispatch);
        },
      );
      return posts;
    },
    retainedObjects: transport.objects,
    pods,
    hasPod: () => pods.some((pod) => pod.metadata?.uid === podUid),
    deployments,
    writes,
    misplacedSecretWrites,
    materialCreates: () => materialCreates,
    releaseCreates: () => releaseCreates,
    firstGatewayStart: () => firstGatewayStart?.(),
    getObject: <T extends KubernetesObject>(kind: string, name: string) =>
      transport.objects.get(transport.key(kind, name)) as T | undefined,
    hasObject: (kind: string, name: string) => transport.objects.has(transport.key(kind, name)),
  };
}
