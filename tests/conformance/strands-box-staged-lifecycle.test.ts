import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import test from "node:test";

import {
  KubernetesObjectApi,
  type KubernetesObject,
  type V1ConfigMap,
  type V1Secret,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ObjectSerializer } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/serializer.js";
import { decodeReplacementRuntime } from "../../apps/controller/src/drivers/compute/kubernetes/replacement-runtime.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box.ts";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import { stagedStockFixture } from "../fixtures/strands-box.ts";
import { gatewayRouting } from "../helpers/kubernetes-routed-scenarios.mjs";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

test("Box requires a measured, pinned launcher for activation and retains evidence until its Pod disappears", async (t) => {
  const {
    staged,
    sandbox: driver,
    proxy,
    fixture,
    prepare,
    sourceId,
    configurationId,
    deployment,
  } = await stagedStockFixture();
  const { resourceName: name, namespaceName: namespace } = driver.harnessResource(staged);
  const transportToken = "synthetic-transport";
  const version = randomUUID();
  const podUid = randomUUID();
  const directory = await temporaryDirectory(t, "oce-box-activation-");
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
      "/CN=" + podUid,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      `subjectAltName=DNS:localhost,DNS:${name}.${namespace}.svc,DNS:${name}-status.${namespace}.svc`,
      "-keyout",
      directory + "/key.pem",
      "-out",
      directory + "/peer.pem",
    ],
    { stdio: "ignore" },
  );
  const tls = {
    key: readFileSync(directory + "/key.pem"),
    cert: readFileSync(directory + "/peer.pem", "utf8"),
  };
  let receipt: unknown;
  let state = "starting";
  const port = await listen(
    t,
    createServer(tls, (req, res) => {
      assert.equal(req.headers.authorization, "Bearer " + transportToken);
      assert.equal(req.method, "GET");
      assert.equal(req.url, "/revisions/" + staged.revision.id + "/readiness");
      res.end(JSON.stringify({ state, staged: receipt }));
    }),
  );
  const resources = new Map<string, KubernetesObject>();
  const key = (ref: KubernetesObject) => ref.kind + "/" + ref.metadata!.name;
  const create = (ref: KubernetesObject) => {
    assert.equal(resources.has(key(ref)), false);
    const stored =
      ref.kind === "NetworkPolicy"
        ? (ObjectSerializer.deserialize(
            JSON.parse(JSON.stringify(ObjectSerializer.serialize(ref, "V1NetworkPolicy"))),
            "V1NetworkPolicy",
          ) as KubernetesObject)
        : ref;
    const created = {
      ...stored,
      metadata: { ...stored.metadata, uid: randomUUID(), resourceVersion: "1" },
    };
    resources.set(key(ref), created);
    return created;
  };
  const pods: KubernetesObject[] = [];
  const kubernetes = Object.assign(Object.create(KubernetesObjectApi.prototype), {
    read(ref: KubernetesObject) {
      const object = resources.get(key(ref));
      if (!object) {
        throw Object.assign(new Error("missing"), { code: 404 });
      }
      return object;
    },
    create,
    list: (_apiVersion: string, kind: string) => ({
      items:
        kind === "Pod"
          ? pods
          : [...resources.values()].filter((resource) => resource.kind === kind),
    }),
    delete: (ref: KubernetesObject) => resources.delete(key(ref)),
  });
  const serviceAddress = Reflect.get(driver, "harnessServiceAddress").bind(driver);
  Object.assign(driver, {
    observer: Promise.resolve(kubernetes),
    harnessServiceAddress: async (...args: unknown[]) => {
      await serviceAddress(...args);
      return "localhost:" + port;
    },
    endpointAddresses: async () => [{ cidr: "192.0.2.1/32", port: 443 }],
    gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
  });
  const context = { ...staged, kubernetes, signal: new AbortController().signal, transportToken };
  const labels = {
    "openclaw.dev/namespace": staged.namespace.id,
    "openclaw.dev/agent": staged.revision.agentId,
    "openclaw.dev/revision": staged.revision.id,
  };
  const transport = staged.requirements.environment.find(
    (entry) => entry.name === "APP_SERVER_TOKEN",
  );
  assert.ok(transport && "valueFrom" in transport);
  const transportRef = transport.valueFrom.secretKeyRef;
  create({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { labels, namespace, name: transportRef.name },
    data: { [transportRef.key]: Buffer.from(transportToken).toString("base64") },
  } as KubernetesObject);
  await assert.rejects(driver.provisionHarness(context), /held/);
  const targetRef = await driver.provisionStagedHarness(context);
  const expected = { targetRef, configurationId };
  const { sandboxId } = targetRef;
  assert.equal(resources.get("Deployment/" + name)!.metadata!.uid, sandboxId);
  const rs = {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    name: "fixture-rs",
    uid: randomUUID(),
    controller: true,
  };
  resources.set("ReplicaSet/" + rs.name, {
    metadata: {
      uid: rs.uid,
      ownerReferences: [{ ...rs, kind: "Deployment", name, uid: sandboxId }],
    },
  });
  const pod = {
    metadata: { name: "launcher", uid: podUid, ownerReferences: [rs] },
    status: {
      conditions: [{ type: "Ready", status: "True" }],
      initContainerStatuses: [
        { name: "initialize-listener", state: { terminated: { exitCode: 0, message: tls.cert } } },
      ],
    },
  };
  pods.push(pod);
  const pending = { code: "CREDENTIAL_ACTIVATION_PENDING" };
  await assert.rejects(driver.stagedTarget(context, expected), pending);
  assert.deepEqual(await driver.harnessStatus(context), { state: "starting" });
  const target = await driver.stagedTarget(context, expected);
  assert.equal(target.status, undefined);
  await assert.rejects(driver.activateStagedHarness(context), pending);
  const data = (resources.get("ConfigMap/" + name) as V1ConfigMap).data!;
  const report = {
    challenge: "a".repeat(64),
    released: false,
    versions: { [sourceId]: version },
    policyHash: sha256Hex(data["policy.dw"]!),
    configHash: sha256Hex(data["box.toml"]!),
  };
  receipt = { ...report, policyHash: "0".repeat(64) };
  await assert.rejects(driver.stagedTarget(context, expected), /attest/);
  receipt = report;
  await assert.rejects(driver.activateStagedHarness(context), pending);
  receipt = undefined;

  let latestVersion: string = version;
  proxy.bindCurrentVersion(async () => latestVersion);
  let resolved = 0;
  const push = {
    ...expected,
    injectionPolicies: deployment.injectionPolicies,
    bindings: [
      {
        binding: deployment.bindings[0]!,
        resolveCredential: async () => {
          resolved += 1;
          return { credential: "synthetic-model-key", version };
        },
      },
    ],
  };
  await assert.rejects(
    proxy.configureDeployment(context, {
      ...push,
      targetRef: { ...targetRef, sandboxId: "foreign" },
    }),
    /target changed/u,
  );
  const invalidDelivery = /does not match the admitted execution/u;
  await assert.rejects(
    proxy.configureDeployment(context, { ...push, injectionPolicies: [] }),
    invalidDelivery,
  );
  assert.equal(resolved, 0);
  await assert.rejects(
    proxy.configureDeployment(context, {
      ...push,
      bindings: [
        {
          binding: deployment.bindings[0]!,
          resolveCredential: async () => ({
            credential: "synthetic-model-key",
            version,
            expiresAt: new Date(0).toISOString(),
          }),
        },
      ],
    }),
    invalidDelivery,
  );
  const { credentialProjections } = await proxy.configureDeployment(context, push);
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "pending");
  receipt = { ...report, versions: { [sourceId]: "wrong-version" } };
  await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
  receipt = report;
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  latestVersion = randomUUID();
  assert.deepEqual(await proxy.getDeploymentStatus(context, expected), {
    state: "failed",
    code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
  });
  latestVersion = version;
  await proxy.configureDeployment(context, push);
  assert.equal(resolved, 1);
  const requiresRetirement = { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" };
  const notify = () =>
    proxy.notifyCredentialUpdated(
      { sourceRef: deployment.bindings[0]!.sourceRef },
      async () => assert.fail("Static Box refresh must never resolve fresh material"),
      context.signal,
    );
  await assert.rejects(notify(), requiresRetirement);
  await t.test(
    "a retained copy must identify its Source before an update can proceed",
    async (t) => {
      const key = "ConfigMap/" + name;
      const config = resources.get(key) as V1ConfigMap;
      t.after(() => {
        resources.set(key, config);
      });
      const retained = JSON.parse(config.data!["workload.json"]!);
      const setManifest = (manifest: unknown) => {
        const copy: V1ConfigMap = {
          ...config,
          data: { ...config.data, "workload.json": JSON.stringify(manifest) },
        };
        resources.set(key, copy);
      };
      const withSource = (id: unknown) => ({
        ...retained,
        stockStaged: { ...retained.stockStaged, sourceId: id },
      });
      setManifest(withSource("cs_22222222-2222-4222-8222-222222222222"));
      await notify();
      for (const manifest of [
        null,
        {},
        { stockStaged: {} },
        withSource(1),
        withSource(" "),
        withSource(sourceId + " "),
        withSource("broken"),
      ]) {
        setManifest(manifest);
        await assert.rejects(notify(), invalidDelivery);
      }
      resources.delete(key);
      assert.ok(resources.has(key + "-listener"));
      await assert.rejects(notify(), invalidDelivery);
    },
  );
  await assert.rejects(
    proxy.removeDeployment(context, { targetRef, bindingRefs: ["model"] }),
    requiresRetirement,
  );
  await assert.rejects(driver.prepareStagedHarness(context, []), /placeholder/);
  assert.deepEqual(credentialProjections, [
    { bindingRef: "model", environment: "OPENAI_API_KEY", placeholder: { kind: "runtime" } },
  ]);
  await assert.rejects(
    driver.prepareStagedHarness(context, [
      { ...credentialProjections[0]!, placeholder: { kind: "proxy", value: "other" } },
    ]),
    /placeholder/,
  );
  await assert.rejects(
    driver.prepareStagedHarness(context, [...credentialProjections, ...credentialProjections]),
    /placeholder/,
  );
  await driver.prepareStagedHarness(context, credentialProjections);
  const releaseKey = "ConfigMap/" + name + "-release";
  assert.equal(resources.has(releaseKey), false);
  await driver.activateStagedHarness(context);
  receipt = { ...report, released: true };
  await driver.activateStagedHarness(context);
  const release = resources.get(releaseKey) as V1ConfigMap;
  assert.equal(release.immutable, true);
  assert.deepEqual(JSON.parse(release.data!.release!), {
    sandboxId,
    podUid,
    configurationId,
    versions: report.versions,
    challenge: report.challenge,
    policyHash: report.policyHash,
    configHash: report.configHash,
  });
  await t.test(
    "Compute maintenance can observe this execution but never provision or release one",
    async () => {
      const { revision } = staged;
      const maintenance = { ...prepare, existingHarnessOnly: true as const };
      const compute = fixture.driver;
      const location = { name: namespace, plane: "control" };
      Object.assign(compute, { sandboxNamespaceContext: async () => context });
      state = "serving";
      const readSecret = fixture.clients.core.readNamespacedSecret;
      Object.assign(fixture.clients.core, {
        async readNamespacedSecret(request: { name: string; namespace: string }) {
          const secret = await readSecret(request);
          if (secret.data?.deviceId) {
            secret.data.enrolledRevisionId = Buffer.from(revision.id).toString("base64");
          }
          return secret;
        },
      });
      await assert.rejects(
        fixture.prepare(revision, maintenance),
        /retained Box target is missing/,
      );
      await Reflect.get(compute, "credentialDeploymentTarget").call(
        compute,
        revision,
        location,
        sandboxId,
      );
      const writes = fixture.writes.length;
      assert.equal((await fixture.prepare(revision, maintenance)).ready, true);
      await fixture.activate(revision, maintenance);
      const diagnosticKey = "Service/" + name + "-status";
      const diagnostic = resources.get(diagnosticKey)!;
      resources.delete(diagnosticKey);
      await assert.rejects(fixture.prepare(revision, maintenance), /Service is unavailable/);
      assert.equal(resources.has(diagnosticKey), false);
      resources.set(diagnosticKey, diagnostic);
      pod.metadata.uid = randomUUID();
      await assert.rejects(fixture.prepare(revision, maintenance), /replacement Pod/);
      pod.metadata.uid = podUid;
      state = "starting";
      receipt = report;
      resources.delete(releaseKey);
      assert.equal((await fixture.prepare(revision, maintenance)).ready, false);
      await assert.rejects(
        fixture.activate(revision, maintenance),
        /retained Box execution is unavailable/,
      );
      assert.equal(resources.has(releaseKey), false);
      resources.set(releaseKey, release);
      assert.equal(fixture.writes.length, writes);
    },
  );
  receipt = { ...report, challenge: "b".repeat(64) };
  await assert.rejects(driver.activateStagedHarness(context), /release differs/);
  pod.metadata.uid = randomUUID();
  await assert.rejects(driver.stagedTarget(context, expected), /replacement Pod/);
  pod.metadata.uid = podUid;
  await assert.rejects(driver.cleanup(context), /termination is unconfirmed/);
  assert.ok(resources.has(releaseKey));
  pods.pop();
  await driver.cleanup(context);
  assert.equal(resources.has(releaseKey), false);
  assert.equal(resources.has("Secret/" + name + "-material"), false);
  assert.equal(resources.has("ConfigMap/" + name + "-listener"), false);
  await proxy.removeDeployment(context, { targetRef });
  await notify();
});

test("multi-binding staged Box renews rotating GitHub App and OAuth2 tokens in-place via refresh Secret", async (t) => {
  const { staged, stagedOptions, route, sourceId, configurationId, deployment } =
    await stagedStockFixture();
  const repoSourceId = "cs_" + randomUUID();
  const oauthSourceId = "cs_" + randomUUID();
  const namespaceId = staged.revision.namespaceId;
  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.harnessAuth.tokenServiceInstanceId!;
  const grant = stagedOptions.kubernetes.stockLauncher!.agentGrants![0]!;
  const multiOptions = {
    ...stagedOptions,
    kubernetes: {
      ...stagedOptions.kubernetes,
      stockLauncher: {
        ...stagedOptions.kubernetes.stockLauncher!,
        agentGrants: [
          {
            ...grant,
            allowRepositoryAccess: true,
            allowManagedApiSources: true,
          },
        ],
      },
    },
    policy: {
      ...stagedOptions.policy,
      network: {
        endpoints: [
          { host: "api.openai.com", ports: [443] },
          { host: "github.com", ports: [443] },
          { host: "api.github.com", ports: [443] },
          { host: "oauth.vendor.example", ports: [443] },
        ],
      },
    },
  };
  const driver = new StrandsBoxSandboxDriver(multiOptions, {
    id: deployment.driver.id,
    authentication: { mode: "inCluster" },
    routing: gatewayRouting,
    dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
  });
  driver.workspaceNodePeerLabels = async () => undefined;
  const proxy = new StrandsBoxCredentialProxyDriver(driver);
  const gitInfo = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "GET" as const,
      path: "/acme/app.git/info/refs",
    },
  };
  const gitUpload = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "POST" as const,
      path: "/acme/app.git/git-upload-pack",
    },
  };
  const ghPrCreate = {
    subject: "agent" as const,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "POST" as const,
      path: "/repos/acme/app/pulls",
    },
  };
  const oauthRoute = {
    subject: "agent" as const,
    host: "oauth.vendor.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/me" },
  };
  const multiDeployment = {
    ...deployment,
    bindings: [
      deployment.bindings[0]!,
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: repoSourceId },
        consumer: { kind: "repository" as const },
        projection: { environment: "GITHUB_TOKEN", presentation: "github_repository" as const },
      },
      {
        bindingRef: "plugin:oauth-vendor:oauth",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: oauthSourceId },
        consumer: {
          kind: "plugin" as const,
          pluginId: "oauth-vendor",
          requirement: "oauth",
          connection: "default",
        },
        projection: { environment: "OAUTH_VENDOR_TOKEN", presentation: "bearer" as const },
      },
    ],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      { bindingRef: "repository", allowedRequests: [gitInfo, gitUpload, ghPrCreate] },
      { bindingRef: "plugin:oauth-vendor:oauth", allowedRequests: [oauthRoute] },
    ],
    networkAccessPolicy: {
      allowed: [
        { ...route, subject: "agent" as const },
        gitInfo,
        gitUpload,
        ghPrCreate,
        oauthRoute,
      ],
    },
  };
  const multiStaged = {
    ...staged,
    revision: {
      ...staged.revision,
      credentialDeployment: multiDeployment,
      credentialSources: [
        { sourceId, sourceType: "static" as const, tokenServiceInstanceId },
        {
          sourceId: repoSourceId,
          sourceType: "github-app-installation" as const,
          tokenServiceInstanceId,
        },
        {
          sourceId: oauthSourceId,
          sourceType: "oauth2-refresh-token" as const,
          tokenServiceInstanceId,
        },
      ],
    },
  };

  const { resourceName: name, namespaceName: namespace } = driver.harnessResource(multiStaged);
  const transportToken = "synthetic-transport";
  const podUid = randomUUID();
  const directory = await temporaryDirectory(t, "oce-box-multi-");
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
      "/CN=" + podUid,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      `subjectAltName=DNS:localhost,DNS:${name}.${namespace}.svc,DNS:${name}-status.${namespace}.svc`,
      "-keyout",
      directory + "/key.pem",
      "-out",
      directory + "/peer.pem",
    ],
    { stdio: "ignore" },
  );
  const tls = {
    key: readFileSync(directory + "/key.pem"),
    cert: readFileSync(directory + "/peer.pem", "utf8"),
  };
  let receipt: unknown;
  const port = await listen(
    t,
    createServer(tls, (_req, res) => {
      res.end(JSON.stringify({ state: "starting", staged: receipt }));
    }),
  );
  const resources = new Map<string, KubernetesObject>();
  const key = (ref: KubernetesObject) => ref.kind + "/" + ref.metadata!.name;
  const create = (ref: KubernetesObject) => {
    assert.equal(resources.has(key(ref)), false);
    const stored =
      ref.kind === "NetworkPolicy"
        ? (ObjectSerializer.deserialize(
            JSON.parse(JSON.stringify(ObjectSerializer.serialize(ref, "V1NetworkPolicy"))),
            "V1NetworkPolicy",
          ) as KubernetesObject)
        : ref;
    const created = {
      ...stored,
      metadata: { ...stored.metadata, uid: randomUUID(), resourceVersion: "1" },
    };
    resources.set(key(ref), created);
    return created;
  };
  const patch = (ref: KubernetesObject) => {
    const existing = resources.get(key(ref));
    if (!existing) {
      throw Object.assign(new Error("missing"), { code: 404 });
    }
    const updated = {
      ...existing,
      ...ref,
      metadata: { ...existing.metadata, ...ref.metadata, resourceVersion: "2" },
    };
    resources.set(key(ref), updated);
    return updated;
  };
  const pods: KubernetesObject[] = [];
  const kubernetes = Object.assign(Object.create(KubernetesObjectApi.prototype), {
    read(ref: KubernetesObject) {
      const object = resources.get(key(ref));
      if (!object) {
        throw Object.assign(new Error("missing"), { code: 404 });
      }
      return object;
    },
    create,
    patch,
    list: (_apiVersion: string, kind: string) => ({
      items:
        kind === "Pod"
          ? pods
          : [...resources.values()].filter((resource) => resource.kind === kind),
    }),
    delete: (ref: KubernetesObject) => resources.delete(key(ref)),
  });
  const serviceAddress = Reflect.get(driver, "harnessServiceAddress").bind(driver);
  Object.assign(driver, {
    observer: Promise.resolve(kubernetes),
    harnessServiceAddress: async (...args: unknown[]) => {
      await serviceAddress(...args);
      return "localhost:" + port;
    },
    endpointAddresses: async () => [{ cidr: "192.0.2.1/32", port: 443 }],
    gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
  });
  const context = {
    ...multiStaged,
    kubernetes,
    signal: new AbortController().signal,
    transportToken,
  };
  const labels = {
    "openclaw.dev/namespace": multiStaged.namespace.id,
    "openclaw.dev/agent": multiStaged.revision.agentId,
    "openclaw.dev/revision": multiStaged.revision.id,
  };
  const transport = multiStaged.requirements.environment.find(
    (entry) => entry.name === "APP_SERVER_TOKEN",
  );
  assert.ok(transport && "valueFrom" in transport);
  const transportRef = transport.valueFrom.secretKeyRef;
  create({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { labels, namespace, name: transportRef.name },
    data: { [transportRef.key]: Buffer.from(transportToken).toString("base64") },
  } as KubernetesObject);

  const targetRef = await driver.provisionStagedHarness(context);
  const expected = { targetRef, configurationId };
  const rs = {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    name: "fixture-rs",
    uid: randomUUID(),
    controller: true,
  };
  resources.set("ReplicaSet/" + rs.name, {
    metadata: {
      uid: rs.uid,
      ownerReferences: [{ ...rs, kind: "Deployment", name, uid: targetRef.sandboxId }],
    },
  });
  const pod = {
    metadata: { name: "launcher", uid: podUid, ownerReferences: [rs] },
    status: {
      conditions: [{ type: "Ready", status: "True" }],
      initContainerStatuses: [
        { name: "initialize-listener", state: { terminated: { exitCode: 0, message: tls.cert } } },
      ],
    },
  };
  pods.push(pod);
  await driver.harnessStatus(context);

  const modelVer = randomUUID();
  let repoVer = randomUUID();
  let oauthVer = randomUUID();
  const currentVersions: Record<string, string> = {
    [sourceId]: modelVer,
    [repoSourceId]: repoVer,
    [oauthSourceId]: oauthVer,
  };
  proxy.bindCurrentVersion(async (ref) => currentVersions[ref.id]!);

  const { credentialProjections } = await proxy.configureDeployment(context, {
    ...expected,
    injectionPolicies: multiDeployment.injectionPolicies,
    bindings: [
      {
        binding: multiDeployment.bindings[0]!,
        resolveCredential: async () => ({
          credential: "sk-synthetic-model-key-1234",
          version: modelVer,
        }),
      },
      {
        binding: multiDeployment.bindings[1]!,
        resolveCredential: async () => ({
          credential: "ghs_initial_github_token_1234",
          version: repoVer,
          expiresAt: "2026-12-01T01:00:00.000Z",
        }),
      },
      {
        binding: multiDeployment.bindings[2]!,
        resolveCredential: async () => ({
          credential: "oauth_initial_access_token_1234",
          version: oauthVer,
          expiresAt: "2026-12-01T01:00:00.000Z",
        }),
      },
    ],
  });

  const data = (resources.get("ConfigMap/" + name) as V1ConfigMap).data!;
  const report = {
    challenge: "c".repeat(64),
    released: false,
    versions: { [sourceId]: modelVer, [repoSourceId]: repoVer, [oauthSourceId]: oauthVer },
    policyHash: sha256Hex(data["policy.dw"]!),
    configHash: sha256Hex(data["box.toml"]!),
  };
  receipt = report;
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  await driver.prepareStagedHarness(context, credentialProjections);
  await driver.activateStagedHarness(context);
  receipt = { ...report, released: true };
  await driver.activateStagedHarness(context);

  // Rotating renewal fails closed if no renewalAuthorizer is bound.
  repoVer = randomUUID();
  currentVersions[repoSourceId] = repoVer;
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[1]!.sourceRef },
      async () => assert.fail("Unbound renewalAuthorizer must never resolve"),
      context.signal,
    ),
    /renewal authorizer/i,
  );
  const refreshKey = "Secret/" + name + "-refresh";
  assert.equal(resources.has(refreshKey), false);

  // Rotating renewal creates and updates ${name}-refresh Secret without retiring the Pod!
  let renewalAllowed = true;
  proxy.bindRenewalAuthorizer(async () => renewalAllowed);
  await proxy.notifyCredentialUpdated(
    { sourceRef: multiDeployment.bindings[1]!.sourceRef },
    async () => ({
      credential: "ghs_renewed_github_token_5678",
      version: repoVer,
      expiresAt: "2026-12-01T02:00:00.000Z",
    }),
    context.signal,
  );
  assert.ok(resources.has(refreshKey));
  const refreshSecret = resources.get(refreshKey) as V1Secret;
  const parsedRefresh = JSON.parse(
    Buffer.from(refreshSecret.data!["tokens.json"]!, "base64").toString("utf8"),
  );
  assert.deepEqual(parsedRefresh.tokens[repoSourceId], {
    version: repoVer,
    value: "ghs_renewed_github_token_5678",
    expiresAt: "2026-12-01T02:00:00.000Z",
  });
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");

  // Second rotating Source renewal merges into the same ${name}-refresh Secret.
  oauthVer = randomUUID();
  currentVersions[oauthSourceId] = oauthVer;
  await proxy.notifyCredentialUpdated(
    { sourceRef: multiDeployment.bindings[2]!.sourceRef },
    async () => ({
      credential: "oauth_renewed_access_token_5678",
      version: oauthVer,
      expiresAt: "2026-12-01T02:00:00.000Z",
    }),
    context.signal,
  );
  const updatedRefresh = JSON.parse(
    Buffer.from((resources.get(refreshKey) as V1Secret).data!["tokens.json"]!, "base64").toString(
      "utf8",
    ),
  );
  assert.equal(updatedRefresh.tokens[repoSourceId].version, repoVer);
  assert.equal(updatedRefresh.tokens[oauthSourceId].version, oauthVer);
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");

  // Static Source update STILL requires runtime retirement and never calls resolve.
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[0]!.sourceRef },
      async () => assert.fail("Static Box update must never resolve"),
      context.signal,
    ),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );

  // A held launcher (released: false) must not treat an unprojected refresh version as ready.
  receipt = { ...report, released: false };
  assert.deepEqual(await proxy.getDeploymentStatus(context, expected), {
    state: "failed",
    code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
  });
  receipt = { ...report, released: true };

  // A stopped, withdrawn, or IAM-revoked target refuses renewal before resolve().
  renewalAllowed = false;
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[1]!.sourceRef },
      async () => assert.fail("Unauthorized/stopped Box renewal must never resolve"),
      context.signal,
    ),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );

  // Late completion race: if Stop/withdrawal/IAM revocation lands while resolve() is in-flight,
  // delivery fails closed and never writes the newly resolved token into ${name}-refresh.
  renewalAllowed = true;
  const racingVer = randomUUID();
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[1]!.sourceRef },
      async () => {
        renewalAllowed = false;
        return {
          credential: "ghs_late_completion_blocked_9999",
          version: racingVer,
          expiresAt: "2026-12-01T03:00:00.000Z",
        };
      },
      context.signal,
    ),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );
  const afterLateRace = JSON.parse(
    Buffer.from((resources.get(refreshKey) as V1Secret).data!["tokens.json"]!, "base64").toString(
      "utf8",
    ),
  );
  assert.equal(afterLateRace.tokens[repoSourceId].version, repoVer);
  assert.notEqual(afterLateRace.tokens[repoSourceId].version, racingVer);

  // Cleanup removes material, refresh, and release objects once Pod disappears.
  pods.pop();
  await driver.cleanup(context);
  assert.equal(resources.has("Secret/" + name + "-material"), false);
  assert.equal(resources.has(refreshKey), false);
  assert.equal(resources.has("ConfigMap/" + name + "-release"), false);
});

test("Strands Box staged repository revision skips OpenShell inspectedWorkspace check in KubernetesComputeDriver", async () => {
  const { staged, fixture, proxy, sourceId, deployment } = await stagedStockFixture();
  const repoSourceId = "cs_" + randomUUID();
  const namespaceId = staged.revision.namespaceId;
  const gitInfo = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "GET" as const,
      path: "/acme/app.git/info/refs",
    },
  };
  const gitUpload = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "POST" as const,
      path: "/acme/app.git/git-upload-pack",
    },
  };
  const repositoryNetworkPolicy = admitRepositoryNetworkPolicy(
    [{ repository: "acme/app", access: "read" }],
    [{ repository: "acme/app", access: "write" }],
  )!;
  const revision = {
    ...staged.revision,
    gatewayManagedMode: false,
    executionAdmission: {
      version: 8 as const,
      mode: "standalone" as const,
    },
    sandboxPolicy: {
      ...staged.revision.sandboxPolicy!,
      repositoryNetworkPolicy,
    },
    repositoryCredentials: {
      authorization: "credential_source" as const,
      driver: {
        id: "repo-github",
        implementation: "github-app",
        configurationId: "b".repeat(64),
      },
      bindings: [
        {
          repositoryRef: "acme/app",
          profile: "github-repository" as const,
          backendId: "repo-github",
          grant: {
            providerInstanceId: "github-app-1",
            repositoryId: "acme/app",
            grantId: "grant-1",
          },
        },
      ],
    },
    credentialSources: [
      {
        sourceId,
        sourceType: "static" as const,
        tokenServiceInstanceId: "issuer",
      },
      {
        sourceId: repoSourceId,
        sourceType: "github-app-installation" as const,
        tokenServiceInstanceId: "issuer",
        scope: {
          installationId: "12345",
          appId: "67890",
          repositories: ["acme/app"],
          permissions: { contents: "read" },
        },
      },
    ],
    credentialDeployment: {
      ...deployment,
      networkAccessPolicy: {
        allowed: [...deployment.networkAccessPolicy.allowed, gitInfo, gitUpload],
      },
      bindings: [
        deployment.bindings[0]!,
        {
          bindingRef: "repository",
          sourceRef: { kind: "credential_source" as const, namespaceId, id: repoSourceId },
          consumer: { kind: "repository" as const },
          projection: { environment: "GITHUB_TOKEN", presentation: "github_repository" as const },
        },
      ],
      injectionPolicies: [
        deployment.injectionPolicies[0]!,
        { bindingRef: "repository", allowedRequests: [gitInfo, gitUpload] },
      ],
    },
    compute: { ...staged.revision.compute },
  };
  // Immutable SHA-256 image digests are required for repository-policy snapshots.
  Object.assign(fixture.driver["options"].images, {
    gateway: `registry.example/gateway@sha256:${"a".repeat(64)}`,
    agent: `registry.example/strands-box@sha256:${"b".repeat(64)}`,
  });
  Object.assign(revision.compute, {
    admission: fixture.driver.admitRevision(revision),
  });

  // Even with gatewayManagedMode: false (which fails admitsRepositoryWorkspace),
  // a Strands Box staged repository revision must NOT trigger the OpenShell inspectedWorkspace error.
  const encoded = fixture.driver.snapshotRuntimeInputs(revision);
  assert.ok(encoded, "Expected encoded runtime inputs for Strands Box repository revision");
  const parsed = decodeReplacementRuntime(encoded);
  assert.ok(parsed);
  assert.equal(parsed.scope, "repository-policy");
  assert.equal(parsed.workspace, undefined);

  // Contrast: a non-Strands Box staged repository revision with gatewayManagedMode: false still fails closed.
  const openShellSandbox = Object.assign(Object.create(Object.getPrototypeOf(fixture.sandbox)), {
    ...fixture.sandbox,
    implementation: "openshell",
  });
  Object.assign(fixture.driver, {
    sandboxDriver: openShellSandbox,
    credentialDeliveryRegistration: {
      ref: { ...deployment.driver, implementation: "openshell" },
      require: (capability: string) => (capability === "sandbox" ? openShellSandbox : proxy),
    },
  });
  const openShellRevision = {
    ...revision,
    sandboxPolicy: { ...revision.sandboxPolicy, implementation: "openshell" },
    credentialDeployment: {
      ...revision.credentialDeployment,
      driver: { ...deployment.driver, implementation: "openshell" },
    },
    compute: { ...revision.compute },
  };
  Object.assign(openShellRevision.compute, {
    admission: fixture.driver.admitRevision(openShellRevision),
  });
  assert.throws(
    () => fixture.driver.snapshotRuntimeInputs(openShellRevision),
    /Staged repository credentials require a valid managed Workspace route\./,
  );
});
