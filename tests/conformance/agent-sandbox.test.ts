import assert from "node:assert/strict";
import { test } from "node:test";
import { KubernetesObjectApi } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ObjectSerializer } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/serializer.js";
import type { SandboxHarnessContext } from "../../packages/contracts/src/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import { AgentSandboxDriver } from "../../apps/controller/src/drivers/sandbox/agent-sandbox/driver.ts";
import { SandboxEndpointPending } from "../../apps/controller/src/drivers/sandbox/endpoint-pending.ts";
import { ComputeStopYieldedError } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { revision as makeRevision } from "./plugin-compute-fixtures.ts";
import {
  pluginRuntimeConfigMapData,
  pluginRuntimeSpecForRevision,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
} from "../../apps/controller/src/drivers/compute/plugin-runtime.ts";

const transportSecret = `harness-secrets-${sha256Hex("agent-1", 12)}-${sha256Hex("rev-1", 12)}`;
const workspaceClaim = `workspace-${sha256Hex("agent-1", 12)}`;
const syntheticModelKey = "SYNTHETIC-OCE-EGRESS-00000000-0000-4000-8000-000000000001-v1";

interface FixtureSandbox {
  metadata: {
    name: string;
    uid: string;
    labels: Record<string, string>;
    deletionTimestamp?: string;
  };
  spec: {
    podTemplate: {
      spec: { containers: { image: string; securityContext: { privileged: boolean } }[] };
    };
  };
}

test("creates, verifies, reuses, and removes only the owned Sandbox", async () => {
  const client = Object.create(KubernetesObjectApi.prototype) as KubernetesObjectApi;
  let resource: FixtureSandbox | undefined;
  let lingeringResource: FixtureSandbox | undefined;
  let stopClaim: { metadata: { name: string; uid: string } } | undefined;
  let service: { metadata: { uid: string }; spec: unknown } | undefined;
  let policy:
    | { metadata: { uid: string }; spec: { ingress: { _from?: unknown; from?: unknown }[] } }
    | undefined;
  const operations: string[] = [];
  let extraPolicy: unknown;
  let holdDeletion = false;
  let orphanPod = false;
  let extraOwnedPod = false;
  let wrongClaim = false;
  let creates = 0;
  let deletedUid: string | undefined;
  let podOwnerUid = "sandbox-uid";
  let observedPodUid = "pod-uid";
  let podReady = true;
  let podExists = true;
  let podPhase = "Running";
  let lock: { metadata: { name: string; uid: string } } | undefined;
  Object.assign(client, {
    read: async (target: { kind: string; metadata?: { name?: string } }) => {
      if (target.kind === "PersistentVolumeClaim") {
        return {
          metadata: {
            name: workspaceClaim,
            namespace: "tenant",
            uid: "workspace-uid",
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/namespace": "ns-1",
              "openclaw.dev/agent": wrongClaim ? "other" : "agent-1",
            },
          },
        };
      }
      if (target.kind === "ConfigMap") {
        if (target.metadata?.name?.endsWith("-stop") && stopClaim) {
          return structuredClone(stopClaim);
        }
        throw { code: 404 };
      }
      if (target.kind === "NetworkPolicy") {
        if (!policy) {
          throw { code: 404 };
        }
        return ObjectSerializer.deserialize(structuredClone(policy), "V1NetworkPolicy");
      }
      if (target.kind === "Service") {
        if (!service) {
          throw { code: 404 };
        }
        return ObjectSerializer.deserialize(structuredClone(service), "V1Service");
      }
      if (!resource && !(target.kind === "Pod" && lingeringResource)) {
        throw { code: 404 };
      }
      if (target.kind === "Pod") {
        if (!podExists) {
          throw { code: 404 };
        }
        const podResource = resource ?? lingeringResource!;
        return {
          metadata: {
            ...podResource.metadata,
            uid: observedPodUid,
            ownerReferences: [
              {
                apiVersion: "agents.x-k8s.io/v1beta1",
                kind: "Sandbox",
                name: podResource.metadata.name,
                uid: podOwnerUid,
                controller: true,
              },
            ],
          },
          spec: podResource.spec.podTemplate.spec,
          status: {
            phase: podPhase,
            conditions: [{ type: "Ready", status: podReady ? "True" : "False" }],
          },
        };
      }
      return structuredClone(resource!);
    },
    list: async (_version: string, kind: string) => ({
      items:
        kind === "Pod"
          ? orphanPod
            ? [{}]
            : extraOwnedPod
              ? [
                  {
                    metadata: {
                      name: "other-pod",
                      namespace: "tenant",
                      uid: "extra-pod",
                      ownerReferences: [{ uid: "sandbox-uid" }],
                    },
                  },
                ]
              : resource || lingeringResource
                ? [
                    {
                      metadata: {
                        name: (resource ?? lingeringResource)!.metadata.name,
                        uid: "pod-uid",
                      },
                    },
                  ]
                : []
          : kind === "Sandbox"
            ? resource
              ? [resource]
              : []
            : kind === "ConfigMap"
              ? [...(lock ? [lock] : []), ...(stopClaim ? [stopClaim] : [])]
              : kind === "Service"
                ? service
                  ? [service]
                  : []
                : kind === "NetworkPolicy"
                  ? [
                      ...(policy ? [structuredClone(policy)] : []),
                      ...(extraPolicy ? [extraPolicy] : []),
                    ]
                  : [],
    }),
    create: async (value: unknown) => {
      const kind = (value as { kind: string }).kind;
      if (
        kind === "ConfigMap" &&
        (value as { metadata: { name: string } }).metadata.name.startsWith("oce-as-lock-")
      ) {
        if (lock) {
          throw Object.assign(new Error("lock exists"), { code: 409 });
        }
        const created = structuredClone(value) as { metadata: { name: string; uid: string } };
        created.metadata.uid = "lock-uid";
        lock = created;
        return structuredClone(created);
      }
      if (kind === "ConfigMap") {
        const created = structuredClone(value) as { metadata: { name: string; uid: string } };
        created.metadata.uid = "stop-uid";
        stopClaim = created;
        return structuredClone(created);
      }
      operations.push(`create ${kind}`);
      if (kind === "NetworkPolicy") {
        policy = structuredClone(value) as typeof policy;
        assert.ok(policy);
        policy.metadata.uid = "policy-uid";
        for (const rule of policy.spec.ingress) {
          rule.from = rule._from;
          delete rule._from;
        }
        return structuredClone(policy);
      }
      if (kind === "Service") {
        service = structuredClone(value) as typeof service;
        assert.ok(service);
        service.metadata.uid = "service-uid";
        return structuredClone(service);
      }
      creates++;
      resource = structuredClone(value) as FixtureSandbox;
      resource.metadata.uid = "sandbox-uid";
      return structuredClone(resource);
    },
    delete: async (...args: unknown[]) => {
      const options = args[6] as { preconditions: { uid: string } };
      if ((args[0] as { metadata: { name: string } }).metadata.name.startsWith("oce-as-lock-")) {
        assert.equal(options.preconditions.uid, "lock-uid");
        lock = undefined;
        return {};
      }
      if ((args[0] as { metadata: { name: string } }).metadata.name.endsWith("-stop")) {
        assert.equal(options.preconditions.uid, "stop-uid");
        stopClaim = undefined;
        return {};
      }
      deletedUid = options.preconditions.uid;
      const kind = (args[0] as { kind: string }).kind;
      operations.push(`delete ${kind}`);
      if (kind === "NetworkPolicy") {
        policy = undefined;
      } else if (kind === "Service") {
        service = undefined;
      } else if (holdDeletion && resource) {
        resource.metadata.deletionTimestamp = "2026-12-07T00:00:00Z";
      } else if (!holdDeletion) {
        resource = undefined;
      }
      return {};
    },
  });
  const context = {
    namespace: { id: "ns-1", name: "tenant" },
    revision: {
      id: "rev-1",
      agentId: "agent-1",
      namespaceId: "ns-1",
      sandboxDriverId: "test",
      harness: { id: "codex", mode: "dedicated" },
    },
    requirements: {
      image: "example.invalid/runtime",
      command: ["run"],
      environment: [
        {
          name: "APP_SERVER_TOKEN",
          valueFrom: { secretKeyRef: { name: transportSecret, key: "app-server-token" } },
        },
        { name: "APP_SERVER_PORT", value: "18790" },
      ],
      credentialAttachments: [],
      files: [],
      workspaceMounts: [
        {
          claimName: workspaceClaim,
          subPath: "workspace",
          mountPath: "/home/node/workspace",
          readOnly: false,
        },
        {
          claimName: workspaceClaim,
          subPath: "codex-sessions",
          mountPath: "/home/node/.codex/sessions",
          readOnly: false,
        },
      ],
      retainedDirectories: [],
      labels: {},
      loginMode: "api_key",
    },
    kubernetes: client,
    signal: new AbortController().signal,
  } as unknown as SandboxHarnessContext;
  const driver = new AgentSandboxDriver("test", "qualified-runtime", true);
  wrongClaim = true;
  await assert.rejects(driver.provisionHarness(context), /workspace claim ownership/);
  assert.equal(operations.length, 0);
  wrongClaim = false;
  extraPolicy = { metadata: { name: "other" }, spec: { podSelector: {}, egress: [{}] } };
  await assert.rejects(driver.provisionHarness(context), /additional NetworkPolicy grant/);
  assert.deepEqual(operations, []);
  extraPolicy = {
    metadata: { name: "other" },
    spec: { podSelector: { matchExpressions: [{ key: "x", operator: "Exists" }] } },
  };
  await assert.rejects(driver.provisionHarness(context), /additional NetworkPolicy selector/);
  assert.deepEqual(operations, []);
  extraPolicy = undefined;
  const ref = await driver.provisionHarness(context);
  assert.deepEqual(operations, ["create NetworkPolicy", "create Service", "create Sandbox"]);
  await assert.rejects(
    driver.cleanup({
      namespace: context.namespace,
      kubernetes: context.kubernetes,
      signal: context.signal,
    }),
    /namespace cleanup requires all owned resources/,
  );
  assert.deepEqual(operations, ["create NetworkPolicy", "create Service", "create Sandbox"]);
  assert.ok(policy);
  assert.deepEqual((policy.spec as { egress?: unknown }).egress, []);
  assert.deepEqual(policy.spec.ingress[0]?.from, [
    {
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "tenant" } },
      podSelector: {
        matchLabels: {
          "openclaw.dev/namespace": "ns-1",
          "openclaw.dev/agent": "agent-1",
          "openclaw.dev/workload-role": "gateway",
          "openclaw.dev/network-profile": "broad-egress-v1",
        },
      },
    },
  ]);
  assert.ok(resource);
  assert.equal(resource.metadata.name, ref.resourceName);
  assert.equal((resource.spec as unknown as { shutdownPolicy: string }).shutdownPolicy, "Retain");
  assert.equal((resource.spec as unknown as { operatingMode: string }).operatingMode, "Running");
  assert.equal(Object.hasOwn(resource.spec, "replicas"), false);
  const container = resource.spec.podTemplate.spec.containers[0];
  assert.ok(container);
  assert.equal(container.securityContext.privileged, false);
  const agent = container as unknown as {
    securityContext: {
      readOnlyRootFilesystem: boolean;
      allowPrivilegeEscalation: boolean;
      capabilities: { drop: string[] };
    };
    volumeMounts: { name: string; mountPath: string }[];
  };
  assert.equal(agent.securityContext.readOnlyRootFilesystem, true);
  assert.equal(agent.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(agent.securityContext.capabilities.drop, ["ALL"]);
  for (const [name, mountPath] of [
    ["private-home", "/home/node"],
    ["runtime-assets", "/home/node/openclaw-runtime-assets"],
    ["openclaw-home", "/home/node/.openclaw"],
  ]) {
    assert.deepEqual(
      agent.volumeMounts.filter((mount) => mount.mountPath === mountPath),
      [{ name, mountPath }],
    );
    const volumes: unknown[] = (resource.spec.podTemplate.spec as unknown as { volumes: unknown[] })
      .volumes;
    assert.ok(
      volumes.some((volume) => JSON.stringify(volume) === JSON.stringify({ name, emptyDir: {} })),
    );
  }
  const ports = (container as unknown as { ports: { protocol?: string }[] }).ports;
  assert.deepEqual(
    ports.map((port) => port.protocol),
    ["TCP", "TCP"],
  );
  const podSpec = resource.spec.podTemplate.spec as unknown as {
    initContainers: {
      securityContext: { privileged: boolean; allowPrivilegeEscalation: boolean };
    }[];
    securityContext: { fsGroup: number; runAsNonRoot: boolean; runAsUser: number };
    hostNetwork: boolean;
    hostPID: boolean;
    hostIPC: boolean;
    automountServiceAccountToken: boolean;
  };
  assert.equal(podSpec.securityContext.fsGroup, 1000);
  assert.equal(podSpec.securityContext.runAsNonRoot, true);
  assert.equal(podSpec.securityContext.runAsUser, 1000);
  assert.equal(podSpec.hostNetwork, false);
  assert.equal(podSpec.hostPID, false);
  assert.equal(podSpec.hostIPC, false);
  assert.equal(podSpec.automountServiceAccountToken, false);
  assert.equal(podSpec.initContainers[0]?.securityContext.privileged, false);
  assert.equal(podSpec.initContainers[0]?.securityContext.allowPrivilegeEscalation, false);
  await driver.provisionHarness(context);
  assert.equal(creates, 1);
  ports[0]!.protocol = "UDP";
  await assert.rejects(driver.provisionHarness(context), /does not match/);
  ports[0]!.protocol = "TCP";
  container.securityContext.privileged = true;
  await assert.rejects(driver.provisionHarness(context), /does not match/);
  container.securityContext.privileged = false;
  Object.assign(resource.spec, { replicas: 1 });
  await assert.rejects(driver.provisionHarness(context), /does not match/);
  Reflect.deleteProperty(resource.spec, "replicas");
  assert.ok(service);
  const serviceSpec = service.spec as {
    ports: { nodePort?: number }[];
    selector: Record<string, string>;
  };
  serviceSpec.ports[0]!.nodePort = 30001;
  await assert.rejects(driver.provisionHarness(context), /Service does not match/);
  delete serviceSpec.ports[0]!.nodePort;
  serviceSpec.ports.push({ nodePort: 30002 });
  await assert.rejects(driver.provisionHarness(context), /Service does not match/);
  serviceSpec.ports.pop();
  serviceSpec.selector["openclaw.dev/agent"] = "other";
  await assert.rejects(driver.provisionHarness(context), /Service does not match/);
  serviceSpec.selector["openclaw.dev/agent"] = "agent-1";
  assert.equal(
    (await driver.harnessPeerLabels(context))?.["openclaw.dev/network-profile"],
    "provider-fenced-v1",
  );
  podExists = false;
  await assert.rejects(driver.harnessEndpoint(context), SandboxEndpointPending);
  podExists = true;
  podReady = false;
  await assert.rejects(driver.harnessEndpoint(context), SandboxEndpointPending);
  podOwnerUid = "wrong-sandbox";
  await assert.rejects(driver.harnessEndpoint(context), /Pod ownership/);
  podOwnerUid = "sandbox-uid";
  podPhase = "Failed";
  await assert.rejects(driver.harnessEndpoint(context), /invalid or terminal/);
  podPhase = "Running";
  podReady = true;
  assert.equal(
    (await driver.harnessEndpoint(context)).url,
    `ws://${ref.resourceName}.tenant.svc:18790`,
  );
  podOwnerUid = "wrong-sandbox";
  await assert.rejects(driver.harnessPeerLabels(context), /Pod ownership/);
  podOwnerUid = "sandbox-uid";
  container.image = "unexpected";
  await assert.rejects(driver.provisionHarness(context), /does not match/);
  container.image = "example.invalid/runtime";
  (resource.spec as unknown as { operatingMode: string }).operatingMode = "Stopped";
  await assert.rejects(driver.provisionHarness(context), /does not match/);
  resource.metadata.labels["openclaw.dev/revision"] = "other";
  await assert.rejects(driver.cleanup(context), /ownership/);
  assert.equal(deletedUid, undefined);
  resource.metadata.labels["openclaw.dev/revision"] = "rev-1";
  podOwnerUid = "foreign-sandbox";
  await assert.rejects(driver.cleanup(context), /Pod ownership/);
  assert.equal(deletedUid, undefined);
  podOwnerUid = "sandbox-uid";
  const originalPolicy = structuredClone(policy);
  policy.spec.ingress.push({ from: [] });
  holdDeletion = true;
  await assert.rejects(driver.cleanup(context), ComputeStopYieldedError);
  assert.ok(policy);
  assert.ok(stopClaim);
  await assert.rejects(driver.cleanup(context), ComputeStopYieldedError);
  assert.equal(operations.filter((operation) => operation === "delete Sandbox").length, 1);
  await assert.rejects(driver.provisionHarness(context), /stop is pending/);
  assert.ok(resource);
  resource.metadata.uid = "replacement-sandbox";
  await assert.rejects(driver.cleanup(context), /different Sandbox/);
  resource.metadata.uid = "sandbox-uid";
  delete resource.metadata.deletionTimestamp;
  observedPodUid = "replacement-pod";
  podOwnerUid = "foreign-sandbox";
  await assert.rejects(driver.cleanup(context), /Pod ownership/);
  podOwnerUid = "sandbox-uid";
  await assert.rejects(driver.cleanup(context), ComputeStopYieldedError);
  assert.equal(operations.filter((operation) => operation === "delete Sandbox").length, 2);
  assert.equal(deletedUid, "sandbox-uid");
  lingeringResource = resource;
  resource = undefined;
  await assert.rejects(driver.cleanup(context), ComputeStopYieldedError);
  assert.ok(policy);
  assert.ok(stopClaim);
  lingeringResource = undefined;
  await assert.rejects(driver.provisionHarness(context), /stop is pending/);
  holdDeletion = false;
  await assert.rejects(driver.cleanup(context), /NetworkPolicy does not match/);
  assert.equal(resource, undefined);
  assert.equal(deletedUid, "sandbox-uid");
  assert.notDeepEqual(policy, originalPolicy);
  policy = originalPolicy;
  extraOwnedPod = true;
  await assert.rejects(driver.cleanup(context), /Pods remain/);
  assert.ok(policy);
  extraOwnedPod = false;
  orphanPod = true;
  await assert.rejects(driver.cleanup(context), /Pods remain/);
  assert.ok(policy);
  orphanPod = false;
  await driver.cleanup(context);
  assert.equal(deletedUid, "policy-uid");
  assert.equal(policy, undefined);
  await driver.cleanup(context);
  await driver.provisionHarness(context);
  policy = undefined;
  await assert.rejects(driver.cleanup(context), /missing revision route resource/);
  assert.equal(resource, undefined);
  assert.ok(service);
  await driver.cleanup(context);
  await driver.cleanup({
    namespace: context.namespace,
    kubernetes: context.kubernetes,
    signal: context.signal,
  });
});

test("refuses credential attachments before Kubernetes access", async () => {
  const context = {
    namespace: { id: "ns-1", name: "tenant" },
    revision: {
      id: "rev-1",
      agentId: "agent-1",
      namespaceId: "ns-1",
      sandboxDriverId: "test",
      harness: { id: "codex", mode: "dedicated" },
    },
    requirements: {
      credentialAttachments: [{ sourceId: "unsupported" }],
      files: [],
      workspaceMounts: [],
      command: ["run"],
    },
    signal: new AbortController().signal,
  } as unknown as SandboxHarnessContext;
  await assert.rejects(
    new AgentSandboxDriver("test", "qualified-runtime", true).provisionHarness(context),
    /cannot provision/,
  );
});

test("serializes competing lifecycle operations and retains an aborted lock", async () => {
  const api = Object.create(KubernetesObjectApi.prototype) as KubernetesObjectApi;
  let lock: { metadata: { uid: string } } | undefined;
  const lockUid = (): string | undefined => lock?.metadata.uid;
  let releaseRead: (() => void) | undefined;
  let startedRead: (() => void) | undefined;
  let firstRead = new Promise<void>((resolve) => {
    startedRead = resolve;
  });
  let barrier = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let block = true;
  let releases = 0;
  Object.assign(api, {
    create: async (object: unknown) => {
      if (lock) {
        throw Object.assign(new Error("lock exists"), { code: 409 });
      }
      const created = structuredClone(object) as { metadata: { uid: string } };
      created.metadata.uid = "lock-uid";
      lock = created;
      return structuredClone(created);
    },
    read: async () => {
      if (block) {
        block = false;
        startedRead?.();
        await barrier;
        signal.signal.throwIfAborted();
        throw new Error("blocked read ended");
      }
      throw { code: 404 };
    },
    delete: async (...args: unknown[]) => {
      assert.equal((args[6] as { preconditions: { uid: string } }).preconditions.uid, "lock-uid");
      releases++;
      lock = undefined;
      return {};
    },
  });
  const signal = new AbortController();
  const context = {
    namespace: { id: "ns-1", name: "tenant" },
    revision: {
      id: "rev-1",
      agentId: "agent-1",
      namespaceId: "ns-1",
      sandboxDriverId: "test",
      harness: { id: "codex", mode: "dedicated" },
    },
    requirements: {
      image: "example.invalid/runtime",
      command: ["run"],
      environment: [
        {
          name: "APP_SERVER_TOKEN",
          valueFrom: { secretKeyRef: { name: transportSecret, key: "app-server-token" } },
        },
        { name: "APP_SERVER_PORT", value: "18790" },
      ],
      labels: {},
      credentialAttachments: [],
      files: [],
      workspaceMounts: [],
    },
    kubernetes: api,
    signal: signal.signal,
  } as unknown as SandboxHarnessContext;
  const driver = new AgentSandboxDriver("test", "qualified-runtime", true);
  const first = driver.provisionHarness(context);
  await firstRead;
  await assert.rejects(driver.cleanup(context), { code: 409 });
  assert.equal(releases, 0);
  releaseRead?.();
  await assert.rejects(first, /blocked read ended/);
  assert.equal(releases, 1);

  lock = { metadata: { uid: "foreign-uid" } };
  await assert.rejects(driver.provisionHarness(context), { code: 409 });
  assert.equal(lock.metadata.uid, "foreign-uid");
  lock = undefined;
  block = true;
  firstRead = new Promise<void>((resolve) => {
    startedRead = resolve;
  });
  barrier = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const aborted = driver.provisionHarness(context);
  await firstRead;
  signal.abort();
  releaseRead?.();
  await assert.rejects(aborted, { name: "AbortError" });
  assert.equal(lockUid(), "lock-uid");
  assert.equal(releases, 1);

  lock = undefined;
  Object.assign(api, {
    read: async () => {
      throw { code: 404 };
    },
    list: async () => ({ items: [] }),
    create: async (object: { kind: string }) => {
      if (object.kind !== "ConfigMap") {
        throw new Error("uncertain write");
      }
      const created = structuredClone(object) as unknown as { metadata: { uid: string } };
      created.metadata.uid = "lock-uid";
      lock = created;
      return structuredClone(created);
    },
  });
  const fresh = { ...context, signal: new AbortController().signal };
  await assert.rejects(driver.provisionHarness(fresh), /uncertain write/);
  assert.equal(lockUid(), "lock-uid");
  assert.equal(releases, 1);
});

test("refuses conflicting network labels before Kubernetes access", async () => {
  const context = {
    namespace: { id: "ns-1", name: "tenant" },
    revision: {
      id: "rev-1",
      agentId: "agent-1",
      namespaceId: "ns-1",
      sandboxDriverId: "test",
      harness: { id: "codex", mode: "dedicated" },
    },
    requirements: {
      labels: { "openclaw.dev/network-profile": "broad-egress-v1" },
      environment: [
        {
          name: "APP_SERVER_TOKEN",
          valueFrom: { secretKeyRef: { name: transportSecret, key: "app-server-token" } },
        },
        { name: "APP_SERVER_PORT", value: "18790" },
      ],
      credentialAttachments: [],
      files: [],
      workspaceMounts: [],
      command: ["run"],
    },
    signal: new AbortController().signal,
  } as unknown as SandboxHarnessContext;
  await assert.rejects(
    new AgentSandboxDriver("test", "qualified-runtime", true).provisionHarness(context),
    /launch labels conflict/,
  );
});

test("refuses a model route whose peer cannot be established before Kubernetes access", async () => {
  const context = {
    namespace: { id: "ns-1", name: "tenant" },
    revision: {
      id: "rev-1",
      agentId: "agent-1",
      namespaceId: "ns-1",
      sandboxDriverId: "test",
      harness: { id: "codex", mode: "dedicated" },
    },
    requirements: {
      environment: [{ name: "OPENAI_BASE_URL", value: "http://fixture.local" }],
      credentialAttachments: [],
      files: [],
      workspaceMounts: [],
      command: ["run"],
    },
    signal: new AbortController().signal,
  } as unknown as SandboxHarnessContext;
  await assert.rejects(
    new AgentSandboxDriver("test", "qualified-runtime", true).provisionHarness(context),
    /cannot provision/,
  );
});

test("allows only the verified local fixture Pod and port", async () => {
  const client = Object.create(KubernetesObjectApi.prototype) as KubernetesObjectApi;
  type MockResource = {
    kind: string;
    metadata: { uid: string };
    spec: { ingress: { from?: unknown; _from?: unknown }[]; egress: unknown };
  };
  const resources = new Map<string, MockResource>();
  let mutations = 0;
  let fixtureIp = "invalid";
  let modelKey = syntheticModelKey;
  let secretOwner = "agent-1";
  let extraSecretKey = false;
  let nodeOwner = "agent-1";
  const workspacePolicy: { current?: unknown } = {};
  const nodeName = `workspace-node-${sha256Hex("agent-1", 12)}-${sha256Hex("harness:codex", 12)}`;
  const deletions: { kind: string; uid: string }[] = [];
  let lock: MockResource | undefined;
  let stopClaim: MockResource | undefined;
  Object.assign(client, {
    read: async (target: { kind: string; metadata?: { name?: string } }) => {
      if (target.kind === "ConfigMap" && target.metadata?.name?.endsWith("-stop")) {
        if (!stopClaim) {
          throw { code: 404 };
        }
        return structuredClone(stopClaim);
      }
      if (target.kind === "Secret") {
        if (target.metadata?.name === nodeName) {
          return {
            metadata: {
              name: nodeName,
              namespace: "tenant",
              uid: "node-secret",
              resourceVersion: "1",
              labels: {
                "app.kubernetes.io/managed-by": "openclaw-enterprise",
                "openclaw.dev/namespace": "ns-1",
                "openclaw.dev/agent": nodeOwner,
              },
              annotations: {
                "openclaw.dev/namespace-id": "ns-1",
                "openclaw.dev/agent-id": nodeOwner,
              },
            },
            type: "Opaque",
            data: { setupCode: "c3ludGhldGlj" },
          };
        }
        return {
          metadata: {
            name: transportSecret,
            namespace: "tenant",
            uid: "secret-uid",
            resourceVersion: "1",
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/namespace": "ns-1",
              "openclaw.dev/agent": secretOwner,
              "openclaw.dev/service-principal": "service-principal-plugin-compute",
              "openclaw.dev/revision": "rev-1",
            },
            annotations: {
              "openclaw.dev/namespace-id": "ns-1",
              "openclaw.dev/agent-id": secretOwner,
              "openclaw.dev/service-principal-id": "service-principal-plugin-compute",
              "openclaw.dev/revision-id": "rev-1",
            },
          },
          type: "Opaque",
          data: {
            OPENAI_API_KEY: Buffer.from(modelKey).toString("base64"),
            "app-server-token": Buffer.from("synthetic-transport").toString("base64"),
            ...(extraSecretKey ? { EXTRA: "eA==" } : {}),
          },
        };
      }
      if (target.kind === "PersistentVolumeClaim") {
        return {
          metadata: {
            name: workspaceClaim,
            namespace: "tenant",
            uid: "workspace-uid",
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/namespace": "ns-1",
              "openclaw.dev/agent": "agent-1",
            },
          },
        };
      }
      const value = resources.get(target.kind);
      if (!value) {
        throw { code: 404 };
      }
      if (target.kind === "ConfigMap") {
        return ObjectSerializer.deserialize(structuredClone(value), "V1ConfigMap");
      }
      return structuredClone(value);
    },
    list: async (_version: string, kind: string, namespace: string) => ({
      items:
        kind === "Pod" && namespace === "fixture"
          ? [
              {
                metadata: {
                  namespace: "fixture",
                  name: "model",
                  uid: "fixture-uid",
                  labels: { app: "fixture-model" },
                },
                status: { podIP: fixtureIp },
              },
            ]
          : kind === "NetworkPolicy"
            ? [
                ...(workspacePolicy.current ? [structuredClone(workspacePolicy.current)] : []),
                ...(resources.has(kind) ? [structuredClone(resources.get(kind))] : []),
              ]
            : [],
    }),
    create: async (input: MockResource) => {
      if ((input.metadata as { name?: string }).name?.startsWith("oce-as-lock-")) {
        if (lock) {
          throw Object.assign(new Error("lock exists"), { code: 409 });
        }
        lock = structuredClone(input);
        lock.metadata.uid = "lock-uid";
        return structuredClone(lock);
      }
      if ((input.metadata as { name?: string }).name?.endsWith("-stop")) {
        stopClaim = structuredClone(input);
        stopClaim.metadata.uid = "stop-uid";
        return structuredClone(stopClaim);
      }
      mutations++;
      const value = structuredClone(input);
      value.metadata.uid = `${value.kind}-uid`;
      if (value.kind === "NetworkPolicy") {
        for (const rule of value.spec.ingress) {
          rule.from = rule._from;
          delete rule._from;
        }
      }
      resources.set(value.kind, value);
      return structuredClone(value);
    },
    delete: async (...args: unknown[]) => {
      const target = args[0] as MockResource;
      const options = args[6] as { preconditions: { uid: string } };
      if ((target.metadata as { name?: string }).name?.startsWith("oce-as-lock-")) {
        assert.equal(options.preconditions.uid, "lock-uid");
        lock = undefined;
        return {};
      }
      if ((target.metadata as { name?: string }).name?.endsWith("-stop")) {
        assert.equal(options.preconditions.uid, "stop-uid");
        stopClaim = undefined;
        return {};
      }
      deletions.push({ kind: target.kind, uid: options.preconditions.uid });
      resources.delete(target.kind);
      return {};
    },
  });
  const environment = [
    {
      name: "APP_SERVER_TOKEN",
      valueFrom: { secretKeyRef: { name: transportSecret, key: "app-server-token" } },
    },
    { name: "APP_SERVER_PORT", value: "18790" },
    {
      name: "OPENAI_API_KEY",
      valueFrom: { secretKeyRef: { name: transportSecret, key: "OPENAI_API_KEY" } },
    },
  ];
  const baseUrl = "https://model.as03.test:8123/v1";
  const revision = makeRevision({
    id: "rev-1",
    agentId: "agent-1",
    namespaceId: "ns-1",
    sandboxDriverId: "test",
  });
  Object.assign(revision.harness, {
    configuration: {
      modelProvider: { baseUrl, protocol: "openai-responses", supportsStandaloneWebSearch: false },
    },
  });
  const runtime = pluginRuntimeSpecForRevision(revision, undefined, baseUrl);
  assert.ok(runtime);
  const data = pluginRuntimeConfigMapData(runtime);
  const files = [
    {
      name: "runtime.json",
      environmentVariable: PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
      content: data["runtime.json"]!,
    },
    {
      name: "config.toml",
      environmentVariable: PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
      content: data["config.toml"]!,
    },
  ];
  const context = {
    namespace: { id: "ns-1", name: "tenant" },
    revision,
    requirements: {
      image: "example.invalid/runtime",
      command: ["run"],
      environment,
      labels: {},
      credentialAttachments: [],
      files,
      workspaceMounts: [
        {
          claimName: workspaceClaim,
          subPath: "workspace",
          mountPath: "/home/node/workspace",
          readOnly: false,
        },
        {
          claimName: workspaceClaim,
          subPath: "generated-images",
          mountPath: "/home/node/.codex/generated_images",
          readOnly: false,
        },
        {
          claimName: workspaceClaim,
          subPath: "codex-sessions",
          mountPath: "/home/node/.codex/sessions",
          readOnly: false,
        },
      ],
    },
    kubernetes: client,
    signal: new AbortController().signal,
  } as unknown as SandboxHarnessContext;
  const driver = new AgentSandboxDriver("test", "qualified-runtime", true, {
    namespace: "fixture",
    podLabels: { app: "fixture-model" },
    port: 8123,
    hostname: "model.as03.test",
    secretKey: "OPENAI_API_KEY",
    credentialSha256: sha256Hex(syntheticModelKey),
  });
  assert.throws(
    () =>
      new AgentSandboxDriver("test", "qualified-runtime", true, {
        namespace: "fixture",
        hostname: "api.openai.com",
        podLabels: { app: "fixture-model" },
        port: 8123,
        secretKey: "OPENAI_API_KEY",
        credentialSha256: sha256Hex(syntheticModelKey),
      }),
    /local fixture peer/,
  );
  files[0]!.content += " ";
  await assert.rejects(driver.provisionHarness(context), /workload files differ/);
  assert.equal(mutations, 0);
  files[0]!.content = data["runtime.json"]!;
  modelKey = "SYNTHETIC-OCE-EGRESS-00000000-0000-4000-8000-000000000002-v1";
  await assert.rejects(driver.provisionHarness(context), /credential digest does not match/);
  modelKey = "fixture-value-without-synthetic-format";
  const nonsynthetic = new AgentSandboxDriver("test", "qualified-runtime", true, {
    namespace: "fixture",
    podLabels: { app: "fixture-model" },
    port: 8123,
    hostname: "model.as03.test",
    secretKey: "OPENAI_API_KEY",
    credentialSha256: sha256Hex(modelKey),
  });
  await assert.rejects(nonsynthetic.provisionHarness(context), /credential is not synthetic/);
  assert.equal(mutations, 0);
  modelKey = syntheticModelKey;
  secretOwner = "another-agent";
  await assert.rejects(driver.provisionHarness(context), /credential ownership or keys/);
  secretOwner = "agent-1";
  extraSecretKey = true;
  await assert.rejects(driver.provisionHarness(context), /credential ownership or keys/);
  extraSecretKey = false;
  assert.equal(mutations, 0);
  await assert.rejects(
    driver.provisionHarness(context),
    /cannot establish the exact local fixture route/,
  );
  assert.equal(mutations, 0);
  fixtureIp = "192.0.2.9";
  const wrongHost = new AgentSandboxDriver("test", "qualified-runtime", true, {
    namespace: "fixture",
    hostname: "different.test",
    podLabels: { app: "fixture-model" },
    port: 8123,
    secretKey: "OPENAI_API_KEY",
    credentialSha256: sha256Hex(syntheticModelKey),
  });
  await assert.rejects(
    wrongHost.provisionHarness(context),
    /cannot establish the exact local fixture route/,
  );
  assert.equal(mutations, 0);
  await driver.provisionHarness(context);
  assert.deepEqual((resources.get("ConfigMap") as unknown as { data: unknown }).data, data);
  const afterCreate = mutations;
  await driver.provisionHarness(context);
  assert.equal(mutations, afterCreate);
  const configData = (resources.get("ConfigMap") as unknown as { data: Record<string, string> })
    .data;
  configData["runtime.json"] += " ";
  await assert.rejects(driver.provisionHarness(context), /launch ConfigMap does not match/);
  assert.equal(mutations, afterCreate);
  configData["runtime.json"] = data["runtime.json"]!;
  assert.deepEqual(resources.get("NetworkPolicy")?.spec.egress, [
    {
      to: [
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "fixture" } },
          podSelector: { matchLabels: { app: "fixture-model" } },
        },
      ],
      ports: [{ protocol: "TCP", port: 8123 }],
    },
  ]);
  const config = resources.get("ConfigMap") as unknown as {
    immutable: boolean;
    metadata: { labels: Record<string, string> };
  };
  assert.equal(config.immutable, true);
  config.metadata.labels["openclaw.dev/revision"] = "wrong";
  await assert.rejects(driver.cleanup(context), /ownership/);
  assert.deepEqual(deletions, [{ kind: "Sandbox", uid: "Sandbox-uid" }]);
  config.metadata.labels["openclaw.dev/revision"] = "rev-1";
  await driver.cleanup(context);
  assert.ok(deletions.some((item) => item.kind === "ConfigMap" && item.uid === "ConfigMap-uid"));
  assert.equal(resources.has("ConfigMap"), false);

  const routing = {
    gatewayName: "gateway",
    gatewayNamespace: "control",
    envoyNamespace: "envoy",
    hostname: `occ-gateway-${sha256Hex("control/gateway", 12)}.envoy.svc.cluster.local`,
  };
  const localGateway = { routing, dns: { namespace: "dns", podLabels: { app: "dns" } } };
  const gatewayDriver = new AgentSandboxDriver(
    "test",
    "qualified-runtime",
    true,
    {
      namespace: "fixture",
      podLabels: { app: "fixture-model" },
      port: 8123,
      hostname: "model.as03.test",
      secretKey: "OPENAI_API_KEY",
      credentialSha256: sha256Hex(syntheticModelKey),
    },
    localGateway,
  );
  assert.throws(
    () =>
      new AgentSandboxDriver(
        "test",
        "qualified-runtime",
        true,
        {
          namespace: "fixture",
          podLabels: { app: "fixture-model" },
          port: 8123,
          hostname: "model.as03.test",
          secretKey: "OPENAI_API_KEY",
          credentialSha256: sha256Hex(syntheticModelKey),
        },
        { ...localGateway, routing: { ...routing, hostname: "external.example.com" } },
      ),
    /exact local Envoy/,
  );
  const gatewayContext = {
    ...context,
    requirements: {
      ...context.requirements,
      environment: [
        ...environment,
        {
          name: "OPENCLAW_NODE_SETUP_CODE",
          valueFrom: { secretKeyRef: { name: nodeName, key: "setupCode" } },
        },
        { name: "OPENCLAW_NODE_STATE_DIR", value: "/home/node/.openclaw-node" },
        {
          name: "OPENCLAW_NODE_DISPLAY_NAME",
          value: `agent-${sha256Hex("agent-1", 12)}-workspace`,
        },
        { name: "OPENCLAW_WORKSPACE_BOOTSTRAP", value: "{}" },
      ],
      workspaceMounts: [
        ...context.requirements.workspaceMounts,
        {
          claimName: workspaceClaim,
          subPath: nodeName,
          mountPath: "/home/node/.openclaw-node",
          readOnly: false,
        },
      ],
    },
  } as unknown as SandboxHarnessContext;
  const invalidNodeContext = {
    ...gatewayContext,
    requirements: {
      ...gatewayContext.requirements,
      environment: gatewayContext.requirements.environment.map((entry) =>
        entry.name === "OPENCLAW_NODE_SETUP_CODE"
          ? {
              name: entry.name,
              valueFrom: { secretKeyRef: { name: "other-secret", key: "setupCode" } },
            }
          : entry,
      ),
    },
  };
  await assert.rejects(gatewayDriver.provisionHarness(invalidNodeContext), /cannot provision/);
  nodeOwner = "other-agent";
  await assert.rejects(
    gatewayDriver.provisionHarness(gatewayContext),
    /workspace-node Secret ownership/,
  );
  nodeOwner = "agent-1";
  const exactEgress = {
    to: [
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "envoy" } },
        podSelector: {
          matchLabels: {
            "app.kubernetes.io/component": "proxy",
            "app.kubernetes.io/managed-by": "envoy-gateway",
            "app.kubernetes.io/name": "envoy",
            "gateway.envoyproxy.io/owning-gateway-namespace": "control",
            "gateway.envoyproxy.io/owning-gateway-name": "gateway",
          },
        },
      },
    ],
    ports: [{ protocol: "TCP", port: 10443 }],
  };
  workspacePolicy.current = {
    metadata: {
      name: "allow-node-gateway",
      namespace: "tenant",
      uid: "policy-uid",
      labels: {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/namespace": "ns-1",
      },
      annotations: { "openclaw.dev/namespace-id": "ns-1" },
    },
    spec: {
      podSelector: {
        matchLabels: { "openclaw.dev/workload-role": "agent" },
        matchExpressions: [
          {
            key: "openclaw.dev/network-profile",
            operator: "In",
            values: ["broad-egress-v1", "provider-fenced-v1"],
          },
        ],
      },
      policyTypes: ["Egress"],
      egress: [exactEgress],
    },
  };
  await gatewayDriver.provisionHarness(gatewayContext);
  const egress = resources.get("NetworkPolicy")?.spec.egress as unknown[];
  assert.equal(egress.length, 3);
  assert.deepEqual(egress[1], exactEgress);
  assert.deepEqual(egress[2], {
    to: [
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "dns" } },
        podSelector: { matchLabels: { app: "dns" } },
      },
    ],
    ports: [
      { protocol: "UDP", port: 53 },
      { protocol: "TCP", port: 53 },
      { protocol: "UDP", port: 5353 },
      { protocol: "TCP", port: 5353 },
    ],
  });
  (workspacePolicy.current as { spec: { egress: unknown[] } }).spec.egress.push({});
  await assert.rejects(
    gatewayDriver.provisionHarness(gatewayContext),
    /unexpected workspace-node NetworkPolicy/,
  );
});
