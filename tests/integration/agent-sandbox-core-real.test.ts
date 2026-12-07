import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  KubeConfig,
  KubernetesObjectApi,
  type KubernetesObject,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { AgentSandboxDriver } from "../../apps/controller/src/drivers/sandbox/agent-sandbox/driver.ts";
import { ComputeStopYieldedError } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { networkPolicyToSdk } from "../../apps/controller/src/drivers/kubernetes/network-policy.ts";
import {
  pluginRuntimeConfigMapData,
  pluginRuntimeSpecForRevision,
  PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT,
  PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT,
} from "../../apps/controller/src/drivers/compute/plugin-runtime.ts";
import type { SandboxHarnessContext } from "../../packages/contracts/src/index.ts";
import { asRecord, sha256Hex } from "../../packages/utils/src/index.ts";
import { revision as makeRevision } from "../conformance/plugin-compute-fixtures.ts";
import { validateExplicitK3dLoopbackContext } from "../helpers/kubernetes-real.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { agentSandboxControllerForNodes } from "../../scripts/ci/agent-sandbox.ts";

const selected = process.env.OCC_TEST_AGENT_SANDBOX_CORE_REAL === "1";
const NODE_IMAGE =
  "docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a";
const CONTROLLER_IMAGES = ["amd64", "arm64"].map(
  (architecture) =>
    agentSandboxControllerForNodes({
      items: [
        {
          metadata: { name: "fixture" },
          status: { nodeInfo: { operatingSystem: "linux", architecture } },
        },
      ],
    }).source,
);
const TEST_LABEL = "testing.openclaw.dev/run";
const NAMESPACE_LABEL = "testing.openclaw.dev/disposable-owner";

function pinnedControllerImage(value: unknown): boolean {
  return typeof value === "string" && CONTROLLER_IMAGES.includes(value);
}

test("controller image check accepts only pinned v0.5.2 native manifests", () => {
  assert.equal(
    pinnedControllerImage(
      "registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2@sha256:7e273b836b1f7e5e33c08c68bcf539959ca2b298cb29153e1fab60fd05851248",
    ),
    true,
  );
  assert.equal(
    pinnedControllerImage("registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2"),
    false,
  );
  assert.equal(
    pinnedControllerImage(
      `registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2@sha256:${"a".repeat(64)}`,
    ),
    false,
  );
  assert.equal(
    pinnedControllerImage(
      "example.invalid/agent-sandbox-controller:v0.5.2@sha256:7e273b836b1f7e5e33c08c68bcf539959ca2b298cb29153e1fab60fd05851248",
    ),
    false,
  );
});

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is required`);
  return value;
}

function absent(error: unknown): boolean {
  const value = asRecord(error);
  return [value?.code, value?.statusCode, asRecord(value?.response)?.statusCode].includes(404);
}

test(
  "Core v0.5.2 creates and retires one unready synthetic revision",
  {
    skip: selected
      ? false
      : "Set OCC_TEST_AGENT_SANDBOX_CORE_REAL=1 for an operator-owned disposable k3d namespace.",
    timeout: 240_000,
  },
  async (t) => {
    const kubeconfigPath = required("OCC_TEST_KUBERNETES_KUBECONFIG");
    const kubernetesContext = required("OCC_TEST_KUBERNETES_CONTEXT");
    const namespaceName = required("OCC_TEST_AGENT_SANDBOX_NAMESPACE");
    const namespaceUid = required("OCC_TEST_AGENT_SANDBOX_NAMESPACE_UID");
    const namespaceOwner = required("OCC_TEST_AGENT_SANDBOX_NAMESPACE_OWNER");
    const runtimeClassName = required("OCC_TEST_AGENT_SANDBOX_RUNTIME_CLASS");
    const storageClassName = required("OCC_TEST_AGENT_SANDBOX_STORAGE_CLASS");
    const controllerNamespace = required("OCC_TEST_AGENT_SANDBOX_CONTROLLER_NAMESPACE");
    const controllerDeployment = required("OCC_TEST_AGENT_SANDBOX_CONTROLLER_DEPLOYMENT");
    assert.match(namespaceName, /^oce-as-test-[a-z0-9-]+$/u);
    assert.match(namespaceOwner, /^[a-f0-9]{32}$/u);
    await validateExplicitK3dLoopbackContext({ kubeconfigPath, kubernetesContext });
    const configuration = new KubeConfig();
    configuration.loadFromFile(kubeconfigPath);
    configuration.setCurrentContext(kubernetesContext);
    const api = KubernetesObjectApi.makeApiClient(configuration);
    const target = (
      apiVersion: string,
      kind: string,
      name: string,
      namespace = namespaceName,
    ): KubernetesObject => ({
      apiVersion,
      kind,
      metadata: { name, namespace },
    });
    const read = async (ref: KubernetesObject): Promise<KubernetesObject | undefined> => {
      try {
        return await api.read(
          ref as KubernetesObject & {
            apiVersion: string;
            kind: string;
            metadata: { name: string };
          },
        );
      } catch (error) {
        if (absent(error)) {
          return undefined;
        }
        throw error;
      }
    };
    const namespace = await read({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: namespaceName },
    });
    assert.equal(namespace?.metadata?.uid, namespaceUid, "refusing a changed test namespace UID");
    assert.equal(
      namespace?.metadata?.labels?.[NAMESPACE_LABEL],
      namespaceOwner,
      "test namespace owner marker is missing",
    );
    const controller = await read(
      target("apps/v1", "Deployment", controllerDeployment, controllerNamespace),
    );
    const controllerContainers = asRecord(
      asRecord(asRecord(asRecord(controller)?.spec)?.template)?.spec,
    )?.containers;
    assert.ok(
      Array.isArray(controllerContainers) &&
        controllerContainers.some((entry: unknown) =>
          pinnedControllerImage(asRecord(entry)?.image),
        ),
      "the selected controller must run a digest-pinned v0.5.2 image",
    );

    const run = randomUUID().replaceAll("-", "");
    const namespaceId = `ns_${randomUUID()}`;
    const agentId = `agt_${randomUUID()}`;
    const revisionId = `rev_${randomUUID()}`;
    const modelKey = "SYNTHETIC-OCE-EGRESS-00000000-0000-4000-8000-000000000001-v1";
    const claimName = `workspace-${sha256Hex(agentId, 12)}`;
    const secretName = `harness-secrets-${sha256Hex(agentId, 12)}-${sha256Hex(revisionId, 12)}`;
    const fixtureName = `model-${run.slice(0, 16)}`;
    const owner = { id: namespaceId, name: namespaceName };
    const revision = makeRevision({
      id: revisionId,
      agentId,
      namespaceId,
      sandboxDriverId: "agent-sandbox",
    });
    Object.assign(revision.harness, {
      configuration: {
        modelProvider: {
          baseUrl: "https://model.as03.test/v1",
          protocol: "openai-responses",
          supportsStandaloneWebSearch: false,
        },
      },
    });
    const runtime = pluginRuntimeSpecForRevision(revision, undefined, "https://model.as03.test/v1");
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
    const driver = new AgentSandboxDriver("agent-sandbox", runtimeClassName, true, {
      namespace: namespaceName,
      podLabels: { [TEST_LABEL]: run, "app.kubernetes.io/name": "synthetic-model" },
      port: 443,
      hostname: "model.as03.test",
      secretKey: "OPENAI_API_KEY",
      credentialSha256: sha256Hex(modelKey),
    });
    const context = {
      namespace: owner,
      revision,
      kubernetes: api,
      signal: t.signal,
      requirements: {
        image: NODE_IMAGE,
        command: ["node", "-e", "setInterval(() => {}, 10000)"],
        environment: [
          { name: "APP_SERVER_PORT", value: "18790" },
          {
            name: "APP_SERVER_TOKEN",
            valueFrom: { secretKeyRef: { name: secretName, key: "app-server-token" } },
          },
          {
            name: "OPENAI_API_KEY",
            valueFrom: { secretKeyRef: { name: secretName, key: "OPENAI_API_KEY" } },
          },
          { name: "CODEX_LOGIN_MODE", value: "api_key" },
        ],
        labels: {},
        files,
        credentialAttachments: [],
        retainedDirectories: [],
        loginMode: "api_key",
        workspaceMounts: [
          { claimName, subPath: "workspace", mountPath: "/home/node/workspace", readOnly: false },
          {
            claimName,
            subPath: "generated-images",
            mountPath: "/home/node/.codex/generated_images",
            readOnly: false,
          },
          {
            claimName,
            subPath: "codex-sessions",
            mountPath: "/home/node/.codex/sessions",
            readOnly: false,
          },
        ],
      },
    } as unknown as SandboxHarnessContext;
    const ref = driver.harnessResource(context);
    const refs = {
      sandbox: target("agents.x-k8s.io/v1beta1", "Sandbox", ref.resourceName),
      pod: target("v1", "Pod", ref.resourceName),
      policy: target("networking.k8s.io/v1", "NetworkPolicy", ref.resourceName),
      service: target("v1", "Service", ref.resourceName),
      config: target("v1", "ConfigMap", ref.resourceName),
      fixture: target("v1", "Pod", fixtureName),
      fixturePolicy: target("networking.k8s.io/v1", "NetworkPolicy", fixtureName),
      pvc: target("v1", "PersistentVolumeClaim", claimName),
      secret: target("v1", "Secret", secretName),
      lock: target(
        "v1",
        "ConfigMap",
        `oce-as-lock-${sha256Hex(JSON.stringify(["agent-sandbox", namespaceId]), 32)}`,
      ),
      stop: target("v1", "ConfigMap", `${ref.resourceName}-stop`),
    };
    for (const object of Object.values(refs)) {
      assert.equal(await read(object), undefined, `test name already exists: ${object.kind}`);
    }
    const revisionLabels = {
      "openclaw.dev/sandbox-owner": sha256Hex("agent-sandbox", 20),
      "openclaw.dev/namespace": namespaceId,
      "openclaw.dev/agent": agentId,
      "openclaw.dev/revision": revisionId,
      "openclaw.dev/workload-role": "agent",
    };
    const testLabels = { [TEST_LABEL]: run };
    const erase = async (object: KubernetesObject, labels: Record<string, string>) => {
      const currentNamespace = await read({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: namespaceName },
      });
      assert.equal(
        currentNamespace?.metadata?.uid,
        namespaceUid,
        "refusing cleanup in a replacement namespace",
      );
      assert.equal(
        currentNamespace?.metadata?.labels?.[NAMESPACE_LABEL],
        namespaceOwner,
        "refusing cleanup after ownership changed",
      );
      const observed = await read(object);
      if (!observed) {
        return;
      }
      assert.ok(observed.metadata?.uid, `missing UID: ${object.kind}`);
      for (const [key, value] of Object.entries(labels)) {
        assert.equal(observed.metadata.labels?.[key], value, `refusing foreign ${object.kind}`);
      }
      await api.delete(observed, undefined, undefined, undefined, undefined, "Foreground", {
        preconditions: { uid: observed.metadata.uid },
      });
    };
    let foreignConfigUid: string | undefined;
    t.after(async () => {
      // The namespace is operator-owned. Delete only this test's names and UIDs.
      if (await read(refs.lock)) {
        throw new Error("Operation lock remains; preserve the namespace for operator recovery.");
      }
      if (await read(refs.stop)) {
        throw new Error("Stop claim remains; preserve the namespace for operator recovery.");
      }
      await erase(refs.sandbox, revisionLabels);
      await waitFor(
        "test Sandbox and Pod termination",
        async () => (!(await read(refs.sandbox)) && !(await read(refs.pod)) ? true : undefined),
        { timeoutMs: 90_000, intervalMs: 500 },
      );
      const config = await read(refs.config);
      if (config?.metadata?.uid === foreignConfigUid && foreignConfigUid !== undefined) {
        await erase(refs.config, testLabels);
      } else {
        await erase(refs.config, revisionLabels);
      }
      for (const object of [refs.service, refs.policy]) {
        await erase(object, revisionLabels);
      }
      await erase(refs.fixture, testLabels);
      await waitFor(
        "fixture Pod termination",
        async () => (!(await read(refs.fixture)) ? true : undefined),
        { timeoutMs: 90_000, intervalMs: 500 },
      );
      for (const object of [refs.fixturePolicy, refs.pvc, refs.secret]) {
        await erase(object, testLabels);
      }
      await waitFor(
        "owned test resource cleanup",
        async () => {
          for (const object of Object.values(refs)) {
            if (await read(object)) {
              return undefined;
            }
          }
          return true;
        },
        { timeoutMs: 90_000, intervalMs: 500 },
      );
    });
    const create = (object: KubernetesObject) => api.create(object);
    await create({
      ...refs.pvc,
      metadata: {
        ...refs.pvc.metadata,
        labels: {
          ...testLabels,
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace": namespaceId,
          "openclaw.dev/agent": agentId,
        },
      },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName,
        resources: { requests: { storage: "1Gi" } },
      },
    } as KubernetesObject);
    await create({
      ...refs.secret,
      metadata: {
        ...refs.secret.metadata,
        labels: {
          ...testLabels,
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace": namespaceId,
          "openclaw.dev/agent": agentId,
          "openclaw.dev/service-principal": revision.servicePrincipalId,
          "openclaw.dev/revision": revisionId,
        },
        annotations: {
          "openclaw.dev/namespace-id": namespaceId,
          "openclaw.dev/agent-id": agentId,
          "openclaw.dev/service-principal-id": revision.servicePrincipalId,
          "openclaw.dev/revision-id": revisionId,
        },
      },
      type: "Opaque",
      stringData: { "app-server-token": `synthetic-${run}`, OPENAI_API_KEY: modelKey },
    } as KubernetesObject);
    await create(
      networkPolicyToSdk({
        ...refs.fixturePolicy,
        metadata: { ...refs.fixturePolicy.metadata, labels: testLabels },
        spec: { podSelector: { matchLabels: testLabels }, policyTypes: ["Ingress", "Egress"] },
      } as KubernetesObject),
    );
    await create({
      ...refs.fixture,
      metadata: {
        ...refs.fixture.metadata,
        labels: { ...testLabels, "app.kubernetes.io/name": "synthetic-model" },
      },
      spec: {
        automountServiceAccountToken: false,
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: "fixture",
            image: NODE_IMAGE,
            command: ["node", "-e", "setInterval(() => {}, 10000)"],
            securityContext: {
              readOnlyRootFilesystem: true,
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
          },
        ],
      },
    } as KubernetesObject);
    await waitFor(
      "fixture Pod IP and workspace claim",
      async () => {
        const fixture = await read(refs.fixture);
        const pvc = await read(refs.pvc);
        return asRecord(asRecord(fixture)?.status)?.podIP &&
          asRecord(asRecord(pvc)?.status)?.phase === "Bound"
          ? true
          : undefined;
      },
      { timeoutMs: 90_000, intervalMs: 500 },
    );
    const wrongCredentialDriver = new AgentSandboxDriver("agent-sandbox", runtimeClassName, true, {
      namespace: namespaceName,
      podLabels: { [TEST_LABEL]: run, "app.kubernetes.io/name": "synthetic-model" },
      port: 443,
      hostname: "model.as03.test",
      secretKey: "OPENAI_API_KEY",
      credentialSha256: sha256Hex("different-synthetic-key"),
    });
    await assert.rejects(wrongCredentialDriver.provisionHarness(context), /credential digest/);
    assert.equal(await read(refs.sandbox), undefined);
    assert.equal(await read(refs.policy), undefined);
    await assert.rejects(
      driver.provisionHarness({ ...context, existingHarnessOnly: true }),
      /cannot recreate/,
    );
    for (const object of [refs.sandbox, refs.config, refs.service, refs.policy]) {
      assert.equal(await read(object), undefined);
    }
    const foreign = await create({
      ...refs.config,
      metadata: { ...refs.config.metadata, labels: testLabels },
      immutable: true,
      data: {},
    } as KubernetesObject);
    foreignConfigUid = foreign.metadata?.uid;
    assert.ok(foreignConfigUid);
    await assert.rejects(driver.provisionHarness(context), /ownership/);
    assert.equal(await read(refs.sandbox), undefined);
    assert.equal(await read(refs.policy), undefined);
    await api.delete(foreign, undefined, undefined, undefined, undefined, undefined, {
      preconditions: { uid: foreignConfigUid },
    });
    await waitFor(
      "foreign test ConfigMap deletion",
      async () => (!(await read(refs.config)) ? true : undefined),
      { timeoutMs: 30_000, intervalMs: 250 },
    );
    foreignConfigUid = undefined;
    await driver.provisionHarness(context);
    const sandbox = await read(refs.sandbox);
    assert.ok(sandbox?.metadata?.uid);
    const sandboxSpec = asRecord(asRecord(sandbox)?.spec);
    assert.equal(sandboxSpec?.operatingMode, "Running");
    assert.equal(sandboxSpec?.shutdownPolicy, "Retain");
    assert.equal(Object.hasOwn(sandboxSpec ?? {}, "replicas"), false);
    assert.deepEqual(asRecord(await read(refs.config))?.data, data);
    assert.equal(asRecord(await read(refs.config))?.immutable, true);
    await driver.provisionHarness(context);
    assert.equal((await read(refs.sandbox))?.metadata?.uid, sandbox.metadata.uid);
    const pod = await waitFor("Core Sandbox Pod", () => read(refs.pod), {
      timeoutMs: 90_000,
      intervalMs: 500,
    });
    assert.ok(
      pod.metadata?.ownerReferences?.some(
        (entry) => entry.controller === true && entry.uid === sandbox.metadata!.uid,
      ),
    );
    const conditions = asRecord(asRecord(pod)?.status)?.conditions;
    assert.ok(
      !Array.isArray(conditions) ||
        !conditions.some(
          (entry: unknown) =>
            asRecord(entry)?.type === "Ready" && asRecord(entry)?.status === "True",
        ),
      "synthetic Harness must stay unready",
    );
    await waitFor(
      "driver stops Sandbox",
      async () => {
        try {
          await driver.cleanup(context);
          return true;
        } catch (error) {
          if (error instanceof ComputeStopYieldedError) {
            return undefined;
          }
          throw error;
        }
      },
      { timeoutMs: 90_000, intervalMs: 500 },
    );
    assert.equal(await read(refs.sandbox), undefined);
    assert.equal(await read(refs.config), undefined);
    assert.equal(await read(refs.service), undefined);
    assert.equal(await read(refs.policy), undefined);
    assert.equal(await read(refs.stop), undefined);
    await driver.cleanup(context);
    await driver.cleanup({
      namespace: context.namespace,
      kubernetes: context.kubernetes,
      signal: context.signal,
    });
  },
);
