import {
  githubPullRequestCreationRequest,
  githubRepositoryGitRequests,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import type { LookupOptions } from "node:dns";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import test, { type TestContext } from "node:test";
import { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import {
  holdStockCredentials,
  holdStockKey,
  stockStage,
} from "../../deploy/runtime/strands-box/stock-stage.mjs";

import type {
  KubernetesObject,
  KubernetesObjectApi,
  V1ConfigMap,
  V1Namespace,
  V1NetworkPolicy,
  V1Secret,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { AccessTokenGrantStore } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import {
  kubernetesNamespaceName,
  StockKubernetesNamespace,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { decodeReplacementRuntime } from "../../apps/controller/src/drivers/compute/kubernetes/replacement-runtime.ts";
import {
  createKubernetesClientConfiguration,
  createKubernetesObjectClient,
} from "../../apps/controller/src/drivers/kubernetes/client.ts";
import { recordingApiServer, writeKubeconfig } from "./kubernetes-client-fixture.ts";
import { currentComputeAbortSignal } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { OwnershipFailure } from "../../apps/controller/src/drivers/compute/ownership-failure.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import {
  PUBLIC_GIT_READ_CEDAR_PREDICATES,
  STOCK_RESPONSES_MATCH,
  STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME,
  strandsBoxPublicGitReadRule,
  validateStockRevision,
} from "../../apps/controller/src/drivers/sandbox/strands-box/model.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import {
  strandsBoxAgentModelGrant,
  supportsStrandsBoxCredentialDeployment,
} from "../../apps/controller/src/composition/strands-box-credential-admission.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import {
  SandboxNetworkPolicyConfiguration,
  type SandboxNetworkPolicyRule,
} from "../../packages/contracts/src/index.ts";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import {
  CredentialDeploymentFailedError,
  DependencyUnavailableError,
  InMemoryPlatformState,
  InstalledDriver,
  OpenClawController,
  PostgresCommitOutcomeUnknownError,
  ResourceStateConflictError,
} from "../../packages/occ/src/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  createAtDispatch,
  createStrandsBoxKubernetesStore,
} from "../fixtures/strands-box-kubernetes-store.ts";
import {
  credsdClient,
  credsdLease,
  credsdSocketPath,
  managedBoxSelection,
  preparedHarnessFixture,
  stagedStockFixture,
  stockGitAccess,
} from "../fixtures/strands-box.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { gatewayRouting, routedOptions, tenant } from "../helpers/kubernetes-routed-scenarios.mjs";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { listen } from "../helpers/listen.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

// Direct Driver calls have no Worker. Stand in only for its per-call authorization.
function allowStagedWrite<T>(send: () => Promise<T>): Promise<T> {
  return send();
}

function createListenerTls(directory: string, podUid: string, name: string, namespace: string) {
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
  return {
    key: readFileSync(directory + "/key.pem"),
    cert: readFileSync(directory + "/peer.pem", "utf8"),
  };
}

test("Box requires a measured, pinned launcher for activation and retains evidence until its Pod disappears", async (t) => {
  const modelKey = randomUUID();
  const installationId = "ins_" + randomUUID();
  const installation = {
    id: installationId,
    name: "Box test",
    createdAt: new Date().toISOString(),
  };
  const store = new InMemoryPlatformState();
  await store.transact((unit) => unit.installations.createInstallation(installation));
  const secretDriver = createTestSecretDriver();
  const base = createInstallationDriverConfiguration();
  const drivers = await loadInstallationFile(t, {
    ...base,
    drivers: { ...base.drivers, token_service: { id: "occ", configuration: {} } },
  });
  assert.ok(drivers);
  const runtime = { ...drivers, secretDriver };
  const bootstrap = new OpenClawController(installation, { state: store });
  await installTokenServiceDriver(bootstrap, runtime, store);
  const owner = bootstrap.selectedDriver("token_service");
  const instanceId = bootstrap.currentTokenServiceInstanceId();
  const creation = t.mock.method(secretDriver, "create");
  const observerBinding = t.mock.method(StrandsBoxSandboxDriver.prototype, "bindMaterialObserver");
  const namespaceUid = randomUUID();
  const stockNamespace = StockKubernetesNamespace.from(
    routedOptions({
      stockTenantAdmission: {
        namespaceId: tenant.id,
        namespaceName: kubernetesNamespaceName(tenant.id),
        namespaceUid,
        policyVersion: "v1.36",
      },
    }),
  );
  assert.ok(stockNamespace);
  const {
    staged,
    stagedOptions,
    sandbox: driver,
    proxy,
    fixture,
    prepare,
    sourceId,
    configurationId,
    deployment,
  } = await stagedStockFixture({
    instanceId,
    stockNamespace,
    registerSource: async (namespace) => {
      await store.transact((unit) => unit.namespaces.createNamespace(namespace));
      const source = await owner.createSource(
        {
          type: "static",
          namespaceId: namespace.id,
          name: "Box model",
          secret: modelKey,
          config: { provider_preset: "openai" },
          lifecycleConfig: { settings: {} },
        },
        t.signal,
      );
      return source.id;
    },
  });
  const { resourceName: name, namespaceName: namespace } = driver.harnessResource(staged);
  const transportToken = randomUUID();
  const sourceInstance = {
    sourceRef: deployment.bindings[0]!.sourceRef,
    tokenServiceInstanceId: instanceId,
  };
  const { version } = await owner.resolveCredential(sourceInstance, t.signal);
  assert.ok(version);
  const [observer] = observerBinding.mock.calls[0]!.arguments;
  observerBinding.mock.restore();
  assert.equal(creation.mock.callCount(), 1);
  const [sourceStorage, initialMaterial] = creation.mock.calls[0]!.arguments;
  creation.mock.restore();
  // Change only the authoritative version, with the same model key. Restore the
  // original test store after checking the held launcher's refusal.
  async function withSimulatedVersionDrift(check: () => Promise<void>) {
    await owner.updateSource(sourceInstance, { secret: modelKey }, t.signal);
    try {
      assert.notEqual((await owner.resolveCredential(sourceInstance, t.signal)).version, version);
      await check();
    } finally {
      await secretDriver.update(sourceStorage, initialMaterial);
    }
  }
  const podUid = randomUUID();
  const directory = await temporaryDirectory(t, "oce-box-activation-");
  const tls = createListenerTls(directory, podUid, name, namespace);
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
  let pairedWrites = 0;
  // Each kubelet nudge, with whether its object already existed. Every nudge is
  // refused here: the write it follows must still succeed.
  const nudges: string[] = [];
  const {
    client: kubernetes,
    resources,
    pods,
    key,
    create,
    creates,
    patches,
    patch: applyPolicyPatch,
    hooks,
  } = createStrandsBoxKubernetesStore({
    guardedCreate: true,
    onDuplicateCreate: "assert",
    patchMode: "merge-in-place",
    hooks: {
      beforeCreate: () => {
        pairedWrites += 1;
      },
      onDelete: () => {
        pairedWrites += 1;
      },
    },
    patch(ref, ...args): KubernetesObject {
      if (ref.kind === "NetworkPolicy") {
        return applyPolicyPatch(ref, args[4]);
      }
      assert.equal(key(ref), "Pod/launcher");
      assert.equal(ref.metadata!.namespace, namespace);
      const projection = ref.metadata!.annotations!["openclaw.dev/strands-box-projection"];
      const written =
        projection === "material" ? `Secret/${name}-material` : `ConfigMap/${name}-release`;
      nudges.push(`${projection}:${resources.has(written)}`);
      throw Object.assign(new Error("forbidden"), { code: 403 });
    },
  });
  // Start from Compute's managed Namespace and apply the commissioned Pod Security settings.
  const commissioned: V1Namespace = fixture.read("Namespace", namespace);
  assert.ok(commissioned.metadata?.labels);
  commissioned.metadata.uid = namespaceUid;
  Object.assign(commissioned.metadata.labels, {
    "kubernetes.io/metadata.name": namespace,
    "pod-security.kubernetes.io/enforce": "baseline",
    "pod-security.kubernetes.io/enforce-version": "v1.36",
    "pod-security.kubernetes.io/audit-version": "v1.36",
    "pod-security.kubernetes.io/warn-version": "v1.36",
  });
  resources.set(key(commissioned), commissioned);
  const serviceAddress = Reflect.get(driver, "harnessServiceAddress").bind(driver);
  Object.assign(driver, {
    observer: Promise.resolve(kubernetes),
    harnessServiceAddress: async (...args: unknown[]) => {
      await serviceAddress(...args);
      return "localhost:" + port;
    },
    gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
  });
  const withoutAuthority = {
    ...staged,
    kubernetes,
    signal: new AbortController().signal,
    transportToken,
  };
  const context = { ...withoutAuthority, dispatchStagedWrite: allowStagedWrite };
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
  await t.test(
    "provisionStagedHarness refuses Namespace UID and PSA drift before writing",
    async (t) => {
      for (const change of ["UID", "PSA"] as const) {
        const drifted = structuredClone(commissioned);
        if (change === "UID") {
          drifted.metadata!.uid = randomUUID();
        } else {
          drifted.metadata!.labels!["pod-security.kubernetes.io/enforce"] = "privileged";
        }
        resources.set(key(commissioned), drifted);
        t.after(() => {
          resources.set(key(commissioned), commissioned);
        });
        await assert.rejects(
          driver.provisionStagedHarness(context),
          (error: unknown) =>
            error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
        );
        assert.equal(resources.has("Deployment/" + name), false);
        assert.equal(resources.has("ConfigMap/" + name), false);
      }
    },
  );
  await t.test("provisioning stops on Namespace drift after the ConfigMap create", async (t) => {
    const before = creates.length;
    const drifted = structuredClone(commissioned);
    drifted.metadata!.labels!["pod-security.kubernetes.io/enforce"] = "privileged";
    // Change admission during the Service lookup, after the ConfigMap was committed.
    hooks.afterReadSnapshot = (id) => {
      if (id === `Service/${name}` && resources.has(`ConfigMap/${name}`)) {
        resources.set(key(commissioned), drifted);
      }
    };
    t.after(() => {
      hooks.afterReadSnapshot = undefined;
      resources.set(key(commissioned), commissioned);
    });
    await assert.rejects(
      driver.provisionStagedHarness(context),
      (error: unknown) =>
        error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
    );
    assert.deepEqual(creates.slice(before), [`ConfigMap/${name}`]);
  });
  // With admission restored, resume from the already prepared ConfigMap.
  const targetRef = await driver.provisionStagedHarness(context);
  const expected = { targetRef, configurationId };
  const { sandboxId } = targetRef;
  await t.test(
    "retained NetworkPolicy refuses Namespace drift during DNS resolution",
    async (t) => {
      const policyKey = `NetworkPolicy/${name}`;
      const before = structuredClone(resources.get(policyKey));
      assert.ok(before);
      const created = creates.length;
      const patched = patches.length;
      const address = "10.57.33.21";
      let driftDuringLookup = true;
      let lookedUp = false;
      const lookup = dns.lookup;
      const resolver = t.mock.method(
        dns,
        "lookup",
        async (host: string, options: LookupOptions) => {
          if (host !== "api.openai.com") {
            return lookup(host, options);
          }
          lookedUp = true;
          if (driftDuringLookup) {
            const drifted = structuredClone(commissioned);
            drifted.metadata!.uid = randomUUID();
            resources.set(key(commissioned), drifted);
          }
          // Only DNS is simulated. The Driver must derive the new private-address
          // rule from the saved model route, then recheck the tenant before PATCH.
          return [{ address, family: 4 }];
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        resolver.mock.restore();
        syncBuiltinESMExports();
        resources.set(key(commissioned), commissioned);
        resources.set(policyKey, before);
      });
      await assert.rejects(driver.provisionStagedHarness(context), OwnershipFailure);
      assert.equal(lookedUp, true);
      assert.equal(creates.length, created);
      assert.equal(patches.length, patched, "drift must prevent the retained policy PATCH");
      assert.deepEqual(resources.get(policyKey), before);

      // The same DNS change must cause a real fixture-client PATCH once the
      // commissioned tenant is restored; a no-op refresh would not prove the guard.
      driftDuringLookup = false;
      resources.set(key(commissioned), commissioned);
      await driver.provisionStagedHarness(context);
      assert.equal(patches.length, patched + 1);
      const applied = resources.get(policyKey) as V1NetworkPolicy;
      assert.ok(
        applied.spec?.egress?.some((rule) =>
          rule.to?.some((peer) => peer.ipBlock?.cidr === `${address}/32`),
        ),
      );
    },
  );
  await t.test("missing diagnostic Service refuses Namespace drift during lookup", async (t) => {
    const serviceKey = `Service/${name}-status`;
    const original = resources.get(serviceKey);
    assert.ok(original);
    resources.delete(serviceKey);
    const created = creates.length;
    let observedMissing = false;
    t.after(() => {
      hooks.afterReadSnapshot = undefined;
      resources.set(key(commissioned), commissioned);
      resources.set(serviceKey, original);
    });
    // The first tenant check passes. Admission changes only after the Driver
    // observes the missing Service, before its attempted recreation.
    hooks.afterReadSnapshot = (id, resource) => {
      if (id === serviceKey && resource === undefined) {
        observedMissing = true;
        const drifted = structuredClone(commissioned);
        drifted.metadata!.labels!["pod-security.kubernetes.io/enforce"] = "privileged";
        resources.set(key(commissioned), drifted);
      }
    };
    await assert.rejects(driver.provisionStagedHarness(context), OwnershipFailure);
    assert.equal(observedMissing, true);
    assert.equal(creates.length, created, "drift must prevent Service recreation");
    assert.equal(resources.has(serviceKey), false);
    hooks.afterReadSnapshot = undefined;
    resources.set(key(commissioned), commissioned);
    await driver.provisionStagedHarness(context);
    assert.deepEqual(creates.slice(created), [serviceKey]);
    assert.equal(resources.has(serviceKey), true);
  });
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
  await t.test("listener receipt creation refuses Namespace drift before writing", async (t) => {
    const drifted = structuredClone(commissioned);
    drifted.metadata!.uid = randomUUID();
    resources.set(key(commissioned), drifted);
    t.after(() => {
      resources.set(key(commissioned), commissioned);
    });
    await assert.rejects(driver.harnessStatus(context), /Stock tenant identity/);
    assert.equal(resources.has(`ConfigMap/${name}-listener`), false);
  });
  assert.deepEqual(await driver.harnessStatus(context), { state: "starting" });
  const target = await driver.stagedTarget(context, expected);
  assert.equal(target.status, undefined);
  await assert.rejects(driver.activateStagedHarness(context), pending);
  const data = (resources.get("ConfigMap/" + name) as V1ConfigMap).data!;
  let report = {
    challenge: "a".repeat(64),
    materialProof: "0".repeat(64),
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

  // Use production composition for both initial binding and recovery.
  function pair(sandbox: StrandsBoxSandboxDriver, delivery: StrandsBoxCredentialProxyDriver) {
    return new InstalledDriver(
      { id: sandbox.id, implementation: sandbox.implementation, configuration: stagedOptions },
      { capabilities: { sandbox, credential_proxy: delivery } },
    );
  }
  const registration = pair(driver, proxy);
  async function startController() {
    const controller = new OpenClawController(installation, {
      state: store,
      driverConfigurations: [driver.id, "other-delivery"].map((driverId) => ({
        capability: "sandbox" as const,
        driverId,
        implementation: "strands-box",
        definition: {
          configurationSchema: StrandsBoxSandboxDriver.configurationSchema,
          validateConfiguration: StrandsBoxSandboxDriver.validateConfiguration,
          configurationContributions: [SandboxNetworkPolicyConfiguration],
        },
      })),
    });
    controller.installDriver(registration, ["sandbox", "credential_proxy"]);
    await installTokenServiceDriver(
      controller,
      {
        ...runtime,
        nativeCredentialDelivery: { kind: "strands-box", sandbox: driver, proxy },
        sandboxDriver: driver,
        sandboxRegistration: registration,
        credentialDeliveryRegistration: registration,
      },
      store,
    );
    assert.equal(controller.currentTokenServiceInstanceId(), instanceId);
    return controller;
  }
  const verifierBinding = t.mock.method(proxy, "bindProjectionVerifier");
  const controller = await startController();
  const [verify] = verifierBinding.mock.calls[0]!.arguments;
  verifierBinding.mock.restore();
  let resolved = 0;
  const push = {
    ...expected,
    bindings: [
      {
        bindingRef: deployment.bindings[0]!.bindingRef,
        resolveCredential: async () => {
          resolved += 1;
          return { credential: modelKey, version };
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
    proxy.configureDeployment(context, {
      ...push,
      bindings: [{ ...push.bindings[0]!, bindingRef: "not-admitted" }],
    }),
    invalidDelivery,
  );
  assert.equal(resolved, 0);
  await assert.rejects(
    proxy.configureDeployment(context, {
      ...push,
      bindings: [
        {
          bindingRef: deployment.bindings[0]!.bindingRef,
          resolveCredential: async () => ({
            credential: modelKey,
            version,
            expiresAt: new Date(0).toISOString(),
          }),
        },
      ],
    }),
    invalidDelivery,
  );
  const materialKey = "Secret/" + name + "-material";
  const releaseKey = "ConfigMap/" + name + "-release";
  // A value Box cannot carry is refused with its reason, naming the Source but not the value.
  const shortValue = "twelve-chars";
  await assert.rejects(
    proxy.configureDeployment(context, {
      ...push,
      bindings: [
        {
          bindingRef: deployment.bindings[0]!.bindingRef,
          resolveCredential: async () => ({ credential: shortValue, version }),
        },
      ],
    }),
    (error: Error) =>
      error.message ===
        `Strands Box cannot deliver the value of Source ${deployment.bindings[0]!.sourceRef.id}: it must be 16 to 4096 printable ASCII characters without spaces and must not start with strands_box_.` &&
      !error.message.includes(shortValue),
  );
  assert.equal(resources.has(materialKey), false);
  function substitute(secret: V1Secret, field: "credential" | "proofKey" = "credential") {
    const changed = structuredClone(secret);
    const payload: { proofKey: string; deliveries: [{ version: string; value: string }] } =
      JSON.parse(Buffer.from(changed.data!["material.json"]!, "base64").toString());
    assert.equal(payload.deliveries[0].version, version);
    if (field === "proofKey") {
      payload.proofKey = payload.proofKey === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
    } else {
      payload.deliveries[0].value = randomUUID();
    }
    changed.data!["material.json"] = Buffer.from(JSON.stringify(payload)).toString("base64");
    return changed;
  }
  await assert.rejects(
    proxy.configureDeployment(context, {
      ...push,
      bindings: [
        {
          bindingRef: deployment.bindings[0]!.bindingRef,
          resolveCredential: async () => ({ credential: randomUUID(), version }),
        },
      ],
    }),
    {
      name: "ResourceStateConflictError",
      message: "The projected static credential does not match its Source.",
    },
  );
  assert.equal(resources.has(materialKey), false);
  const replacement = new OCCTokenServiceDriver(
    "other-owner",
    installationId,
    secretDriver,
    randomUUID(),
    store,
  );
  const otherSandbox = new StrandsBoxSandboxDriver(stagedOptions, {
    ...managedBoxSelection,
    id: "other-delivery",
  });
  const otherProxy = new StrandsBoxCredentialProxyDriver(otherSandbox);
  controller.registerDriver(pair(otherSandbox, otherProxy));
  controller.registerDriver(replacement);
  async function checkDispatch(
    resourceKey: string,
    dispatch: (signal: AbortSignal) => Promise<unknown>,
  ) {
    for (const { action, change, error, late } of [
      {
        action: "sandbox only",
        change: () => {
          const tokenService = controller.selectedDriver("token_service");
          controller.selectDriver("sandbox", otherSandbox.id);
          assert.equal(controller.selectedDriver("sandbox"), otherSandbox);
          assert.equal(controller.selectedDriver("credential_proxy"), proxy);
          assert.equal(controller.selectedDriver("token_service"), tokenService);
        },
        error: DependencyUnavailableError,
      },
      {
        action: "owner change",
        change: () => controller.selectDriver("token_service", replacement.id),
        error: DependencyUnavailableError,
      },
      {
        action: "delivery change",
        change: () => controller.selectDriver("credential_proxy", otherProxy.id),
        error: DependencyUnavailableError,
      },
      {
        action: "verifier rebind",
        change: () => proxy.bindProjectionVerifier((...args) => verify(...args)),
        error: invalidDelivery,
        late: true,
      },
      {
        action: "observer rebind",
        change: () => driver.bindMaterialObserver((...args) => observer(...args)),
        error: invalidDelivery,
        late: true,
      },
      { action: "unchanged selection", change: () => {}, error: undefined },
      {
        action: "cancellation",
        change: (abort: AbortController) => abort.abort(),
        error: { name: "AbortError" },
      },
    ]) {
      await t.test(`${resourceKey.split("/")[0]} CREATE after queued ${action}`, async (t) => {
        const abort = new AbortController();
        t.after(() => {
          controller.selectDriver("sandbox", driver.id);
          controller.selectDriver("token_service", owner.id);
          controller.selectDriver("credential_proxy", proxy.id);
          proxy.bindProjectionVerifier(verify);
          driver.bindMaterialObserver(observer);
          resources.delete(resourceKey);
        });
        // Queue after the real post-read selection check. For rebinding, also
        // let the proxy finish its own identity check before changing the binding.
        const select = controller.selectedDriver.bind(controller);
        let checks = 0;
        let ran = false;
        const apply = () => {
          change(abort);
          ran = true;
        };
        t.mock.method(controller, "selectedDriver", (capability: Parameters<typeof select>[0]) => {
          const selected = select(capability);
          if (capability === "token_service" && ++checks === 2) {
            queueMicrotask(late ? () => queueMicrotask(apply) : apply);
          }
          return selected;
        });
        let writes = 0;
        t.mock.method(kubernetes, "create", async (ref: KubernetesObject) => {
          writes++;
          assert.ok(ran);
          assert.equal(key(ref), resourceKey);
          return create(ref);
        });
        const result = dispatch(abort.signal);
        if (error) {
          await assert.rejects(result, error);
        } else {
          await result;
        }
        assert.ok(ran);
        assert.equal(writes, error ? 0 : 1);
        assert.equal(resources.has(resourceKey), !error);
      });
    }
  }
  assert.deepEqual(nudges, []);
  await t.test("new material requires Worker authority before CREATE", async () => {
    const before = pairedWrites;
    await assert.rejects(proxy.configureDeployment(withoutAuthority, push), {
      name: "DependencyUnavailableError",
      message: "The Box material requires current Worker authority.",
    });
    assert.equal(pairedWrites, before);
    assert.equal(resources.has(materialKey), false);
  });
  function removeGuardedCreate(t: TestContext) {
    // The proxy uses the observer client, while release uses the context client.
    // Both point to this same test-owned object.
    assert.equal(Object.hasOwn(kubernetes, "createAtDispatch"), true);
    assert.equal(Reflect.deleteProperty(kubernetes, "createAtDispatch"), true);
    t.after(() => {
      kubernetes.createAtDispatch = createAtDispatch;
    });
  }
  async function checkFailedPrepare(
    resourceKey: string,
    run: (dispatch: typeof allowStagedWrite) => Promise<unknown>,
  ) {
    for (const failure of [
      new DependencyUnavailableError("Worker transaction rolled back"),
      new PostgresCommitOutcomeUnknownError(),
    ]) {
      const kind = resourceKey.split("/")[0];
      await t.test(`${kind} skips SDK CREATE on prepare ${failure.name}`, async (t) => {
        t.after(() => {
          resources.delete(resourceKey);
        });
        const sdk = t.mock.method(kubernetes, "createAtDispatch");
        let fences = 0;
        // Fail only the prepare transaction after its callback has started.
        // A fresh POST check would succeed if the SDK had already been started.
        const dispatch = async <T>(send: () => Promise<T>) => {
          const first = ++fences === 1;
          const pending = send();
          if (first) {
            await pending.catch(() => {});
            throw failure;
          }
          return pending;
        };
        await assert.rejects(run(dispatch), (error) => error === failure);
        assert.equal(sdk.mock.callCount(), 0);
        assert.equal(fences, 1);
        assert.equal(resources.has(resourceKey), false);
      });
    }
  }
  async function checkTargetDrift(resourceKey: string, run: () => Promise<unknown>) {
    for (const change of ["UID", "Pod Security label", "disappearance"]) {
      await t.test(
        `${resourceKey.split("/")[0]} refuses Namespace ${change} drift during SDK preparation`,
        async (t) => {
          const changed = structuredClone(commissioned);
          if (change === "UID") {
            changed.metadata!.uid = randomUUID();
          } else {
            changed.metadata!.labels!["pod-security.kubernetes.io/audit-version"] = "latest";
          }
          t.after(() => {
            resources.set(key(commissioned), commissioned);
            resources.delete(resourceKey);
          });
          // Discovery and authentication can outlast the initial Namespace check.
          // Change only the live response just before the SDK requests permission to send.
          t.mock.method(
            kubernetes,
            "createAtDispatch",
            (ref: KubernetesObject, dispatch: typeof allowStagedWrite) => {
              assert.equal(key(ref), resourceKey);
              if (change === "disappearance") {
                resources.delete(key(commissioned));
              } else {
                resources.set(key(commissioned), changed);
              }
              return dispatch(async () => kubernetes.create(ref));
            },
          );
          const before = pairedWrites;
          await assert.rejects(
            run(),
            change === "disappearance" ? { code: 404 } : /Stock tenant identity/,
          );
          assert.equal(pairedWrites, before);
          assert.equal(resources.has(resourceKey), false);
        },
      );
    }
    for (const drift of ["replacement", "missing"]) {
      await t.test(
        `${resourceKey.split("/")[0]} refuses Pod ${drift} during SDK preparation`,
        async (t) => {
          const original = pods.slice();
          const before = pairedWrites;
          const beforeNudge = nudges.length;
          let changed = false;
          t.after(() => {
            pods.splice(0, pods.length, ...original);
            resources.delete(resourceKey);
            nudges.splice(beforeNudge);
          });
          t.mock.method(
            kubernetes,
            "createAtDispatch",
            (ref: KubernetesObject, dispatch: typeof allowStagedWrite) => {
              assert.equal(key(ref), resourceKey);
              assert.equal(pods.length, 1);
              assert.equal(pods[0]?.metadata?.uid, podUid);
              const replacement = structuredClone(pod);
              replacement.metadata.uid = randomUUID();
              pods.splice(0, pods.length, ...(drift === "missing" ? [] : [replacement]));
              changed = true;
              return dispatch(async () => kubernetes.create(ref));
            },
          );
          assert.equal(resources.has(resourceKey), false);
          await assert.rejects(
            run(),
            drift === "missing" ? /Awaiting the first Strands execution Pod/ : /replacement Pod/,
          );
          assert.equal(changed, true);
          assert.equal(pairedWrites, before);
          assert.equal(resources.has(resourceKey), false);
          assert.equal(nudges.length, beforeNudge);
        },
      );
    }
  }
  await t.test("new material refuses a create-only client", async (t) => {
    removeGuardedCreate(t);
    const before = pairedWrites;
    await assert.rejects(proxy.configureDeployment(context, push), {
      message: "The Kubernetes client does not support guarded CREATE.",
    });
    assert.equal(pairedWrites, before);
    assert.equal(resources.has(materialKey), false);
  });
  await checkDispatch(materialKey, (signal) =>
    proxy.configureDeployment({ ...context, signal }, push),
  );
  await checkTargetDrift(materialKey, () => proxy.configureDeployment(context, push));
  // Only the one CREATE that succeeded nudges the kubelet, after the Secret exists.
  assert.deepEqual(nudges.splice(0), ["material:true"]);
  for (const stage of ["SDK preparation", "synchronous transport refusal"]) {
    await t.test(`does not reconcile or expose a private error from ${stage}`, async (t) => {
      const refuse = () => {
        throw new Error("private SDK details");
      };
      t.mock.method(
        kubernetes,
        "createAtDispatch",
        (_ref: KubernetesObject, dispatch: typeof allowStagedWrite) =>
          stage === "SDK preparation"
            ? Promise.reject(new Error("private SDK details"))
            : dispatch(refuse),
      );
      const before = pairedWrites;
      await assert.rejects(proxy.configureDeployment(context, push), {
        name: "DependencyUnavailableError",
        message: "Cannot create the Box credential projection.",
      });
      assert.equal(pairedWrites, before);
      assert.equal(resources.has(materialKey), false);
    });
  }
  await checkFailedPrepare(materialKey, (dispatchStagedWrite) =>
    proxy.configureDeployment({ ...context, dispatchStagedWrite }, push),
  );
  for (const { name, failure, lost } of [
    {
      name: "stops material adoption after a Worker rollback despite a stored Secret",
      failure: new DependencyUnavailableError("Worker transaction rolled back"),
      lost: false,
    },
    {
      name: "preserves an unknown POST commit despite a lost SDK reply",
      failure: new PostgresCommitOutcomeUnknownError(),
      lost: true,
    },
  ]) {
    await t.test(name, async (t) => {
      t.after(() => {
        resources.delete(materialKey);
      });
      let writes = 0;
      t.mock.method(kubernetes, "create", async (ref: KubernetesObject) => {
        assert.equal(key(ref), materialKey);
        writes++;
        const stored = create(ref);
        if (lost) {
          throw new Error("Private SDK error after storing the Secret");
        }
        return stored;
      });
      let fences = 0;
      // Like the Worker, wait for an already-started effect to settle before
      // raising the transaction error, even when that effect itself failed.
      const dispatchStagedWrite = async <T>(send: () => Promise<T>) => {
        const post = ++fences === 2;
        const pending = send();
        if (post) {
          await pending.catch(() => {});
          throw failure;
        }
        return pending;
      };
      await assert.rejects(
        proxy.configureDeployment({ ...context, dispatchStagedWrite }, push),
        (error) => error === failure,
      );
      assert.equal(fences, 2);
      assert.equal(writes, 1);
      assert.ok(resources.get(materialKey)?.metadata?.uid);
      assert.equal(resources.has(releaseKey), false);
    });
  }
  // A refused, failed or rolled-back Worker dispatch never nudges, even when the Secret was stored.
  assert.deepEqual(nudges, []);
  for (const { reply, stored, error } of [
    { reply: "changed", stored: "changed", error: invalidDelivery },
    { reply: "lost", stored: "changed", error: invalidDelivery },
    { reply: "changed", stored: "original", error: invalidDelivery },
    { reply: "original", stored: "changed", error: invalidDelivery },
    { reply: "empty", stored: "original", error: invalidDelivery },
    {
      reply: "different UID",
      stored: "original",
      error: {
        name: "DependencyUnavailableError",
        message: "Cannot confirm the Box credential projection.",
      },
    },
    { reply: "original", stored: "original", error: undefined },
  ]) {
    await t.test(`checks create and adoption (reply ${reply}, stored ${stored})`, async (t) => {
      t.after(() => {
        resources.delete(materialKey);
        receipt = undefined;
      });
      let writes = 0;
      // Vary the admitted Secret independently of the response to the writer.
      t.mock.method(kubernetes, "create", async (ref: KubernetesObject) => {
        assert.equal(key(ref), materialKey);
        writes++;
        const original = create(ref);
        const changed = substitute(original as V1Secret);
        if (stored === "changed") {
          resources.set(materialKey, changed);
        }
        if (reply === "lost") {
          throw new Error("Reply lost after commit");
        }
        if (reply === "empty") {
          return undefined as unknown as KubernetesObject;
        }
        if (reply === "different UID") {
          return { ...original, metadata: { ...original.metadata, uid: randomUUID() } };
        }
        return reply === "changed" ? changed : original;
      });
      const before = resolved;
      if (!error) {
        await proxy.configureDeployment(context, push);
      } else {
        await assert.rejects(proxy.configureDeployment(context, push), error);
      }
      const retained = resources.get(materialKey);
      assert.ok(retained?.metadata?.uid);
      if (stored === "original") {
        await proxy.configureDeployment(context, push);
      } else {
        await assert.rejects(proxy.configureDeployment(context, push), /does not match its Source/);
        receipt = await heldReceipt(retained as V1Secret);
        await assert.rejects(
          proxy.getDeploymentStatus(context, expected),
          /does not match its Source/,
        );
        await assert.rejects(driver.activateStagedHarness(context), /does not match its Source/);
      }
      assert.equal(resources.get(materialKey), retained);
      assert.equal(resolved, before + 1);
      assert.equal(writes, 1);
      assert.equal(resources.has(releaseKey), false);
    });
  }
  resolved = 0;
  const lost = t.mock.method(kubernetes, "create", async (ref: KubernetesObject) => {
    create(ref);
    throw new Error("Reply lost after commit");
  });
  const { credentialProjections } = await proxy.configureDeployment(context, push);
  lost.mock.restore();
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "pending");
  async function heldReceipt(secret: V1Secret) {
    const materialPath = directory + "/material.json";
    writeFileSync(materialPath, Buffer.from(secret.data!["material.json"]!, "base64"));
    const sent = Promise.withResolvers<typeof report>();
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        sent.resolve({ ...JSON.parse(chunk.toString()), released: false });
        done();
      },
    });
    const abort = new AbortController();
    const pending = holdStockKey(
      socket,
      { sourceId, configurationId },
      podUid,
      data["box.toml"]!,
      data["policy.dw"]!,
      materialPath,
      directory + "/absent-release",
      abort.signal,
    );
    try {
      return await Promise.race([
        sent.promise,
        pending.then(() => assert.fail("unexpected release")),
      ]);
    } finally {
      abort.abort();
      socket.destroy();
      await assert.rejects(pending, { name: "AbortError" });
    }
  }
  // A launcher may already have read a different value before the correct
  // Secret is restored. A fresh read of Kubernetes and a version match both pass.
  const retainedMaterial = resources.get(materialKey) as V1Secret;
  for (const field of ["credential", "proofKey"] as const) {
    receipt = await heldReceipt(substitute(retainedMaterial, field));
    await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
    assert.equal(resources.has(releaseKey), false);
  }
  report = await heldReceipt(retainedMaterial);
  receipt = { ...report, materialProof: undefined };
  await assert.rejects(driver.activateStagedHarness(context), /attest/);
  receipt = { ...report, challenge: "c".repeat(64) };
  await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
  assert.equal(resources.has(releaseKey), false);
  receipt = { ...report, versions: { [sourceId]: "wrong-version" } };
  await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
  receipt = report;
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  // One nudge for the adopted original reply, one after the lost reply's readback.
  assert.deepEqual(nudges.splice(0), ["material:true", "material:true"]);
  await t.test("first release requires Worker authority before CREATE", async () => {
    const before = pairedWrites;
    await assert.rejects(driver.activateStagedHarness(withoutAuthority), {
      name: "DependencyUnavailableError",
      message: "The Box release requires current Worker authority.",
    });
    assert.equal(pairedWrites, before);
    assert.equal(resources.has(releaseKey), false);
  });
  await t.test("first release refuses a create-only client", async (t) => {
    removeGuardedCreate(t);
    const before = pairedWrites;
    await assert.rejects(driver.activateStagedHarness(context), {
      message: "The Kubernetes client does not support guarded CREATE.",
    });
    assert.equal(pairedWrites, before);
    assert.equal(resources.has(releaseKey), false);
  });
  await checkFailedPrepare(releaseKey, (dispatchStagedWrite) =>
    driver.activateStagedHarness({ ...context, dispatchStagedWrite }),
  );
  await checkDispatch(releaseKey, (signal) => driver.activateStagedHarness({ ...context, signal }));
  await checkTargetDrift(releaseKey, () => driver.activateStagedHarness(context));
  assert.deepEqual(nudges.splice(0), ["release:true"]);
  await t.test("nudgeLauncher skips Pod patch when guarded Namespace drifts", async (t) => {
    const drifted = structuredClone(commissioned);
    drifted.metadata!.uid = randomUUID();
    resources.set(key(commissioned), drifted);
    t.after(() => {
      resources.set(key(commissioned), commissioned);
    });
    const patchSpy = t.mock.method(kubernetes, "patch", async () => {
      assert.fail("nudgeLauncher must not patch Pod after guarded Namespace drift");
    });
    await driver.nudgeLauncher(
      {
        client: kubernetes as unknown as KubernetesObjectApi,
        namespace,
        podName: pod.metadata.name,
        verifyNamespace: async () => {
          const observed = await kubernetes.read({
            apiVersion: "v1",
            kind: "Namespace",
            metadata: { name: stockNamespace.namespaceName },
          });
          stockNamespace.verify(staged.namespace.id, observed);
        },
      },
      "release",
      context.signal,
    );
    assert.equal(patchSpy.mock.callCount(), 0);
  });
  await t.test("a Pod patch that never answers ends at the request deadline", async (t) => {
    t.after(() => resources.delete(releaseKey));
    // Stand-in for the 10 s Kubernetes request timer, so the test need not wait for it.
    const deadlines: AbortController[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      if (ms !== 10_000) {
        return timeout(ms);
      }
      deadlines.push(new AbortController());
      return deadlines.at(-1)!.signal;
    });
    let patched!: () => void;
    const patching = new Promise<void>((resolve) => (patched = resolve));
    // Like the client middleware, the stalled request ends only on its abort signal.
    t.mock.method(kubernetes, "patch", () => {
      const signal = currentComputeAbortSignal();
      patched();
      return new Promise<KubernetesObject>((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });
    const activation = driver.activateStagedHarness(context);
    await patching;
    assert.equal(deadlines.length, 1);
    deadlines[0]!.abort(new DOMException("timed out", "TimeoutError"));
    await activation;
    assert.equal(resources.has(releaseKey), true);
  });
  await t.test("an owner change during verification blocks release", async (t) => {
    const replacement = new OCCTokenServiceDriver(
      "replacement",
      installationId,
      secretDriver,
      randomUUID(),
      store,
    );
    controller.registerDriver(replacement);
    t.after(() => {
      controller.selectDriver("token_service", owner.id);
    });
    const read = secretDriver.withValue.bind(secretDriver);
    const changeSelection: typeof read = async (ref, use) => {
      const result = await read(ref, use);
      controller.selectDriver("token_service", replacement.id);
      return result;
    };
    const reads = t.mock.method(secretDriver, "withValue", changeSelection);
    await assert.rejects(driver.activateStagedHarness(context), DependencyUnavailableError);
    assert.equal(controller.selectedDriver("token_service"), replacement);
    assert.equal(resources.has(releaseKey), false);
    await assert.rejects(proxy.getDeploymentStatus(context, expected), DependencyUnavailableError);
    assert.equal(reads.mock.callCount(), 1);
  });
  await t.test("rebinding the same Source during verification blocks release", async (t) => {
    const read = secretDriver.withValue.bind(secretDriver);
    const rebind: typeof read = async (ref, use) => {
      const value = await read(ref, use);
      await startController();
      return value;
    };
    t.mock.method(secretDriver, "withValue", rebind, { times: 1 });
    await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
    assert.equal(resources.has(releaseKey), false);
  });
  await t.test("invalid Source bytes stay private", async (t) => {
    t.after(() => secretDriver.update(sourceStorage, initialMaterial));
    await secretDriver.update(sourceStorage, "{" + randomUUID());
    const conflict = {
      name: "ResourceStateConflictError",
      message: "The stored TokenService credential is invalid.",
    };
    await assert.rejects(owner.resolveCredential(sourceInstance, t.signal), conflict);
    await assert.rejects(driver.activateStagedHarness(context), conflict);
    assert.equal(resources.has(releaseKey), false);
  });
  await t.test("a valid proof cannot authorize another Pod's Secret", async (t) => {
    t.after(() => {
      resources.set(materialKey, retainedMaterial);
    });
    const changed = structuredClone(retainedMaterial);
    changed.metadata!.ownerReferences![0]!.uid = randomUUID();
    resources.set(materialKey, changed);
    await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
    assert.equal(resources.has(releaseKey), false);
  });
  await withSimulatedVersionDrift(async () => {
    assert.deepEqual(await proxy.getDeploymentStatus(context, expected), {
      state: "failed",
      code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
    });
  });
  const writesBeforeMaterialAdoption = pairedWrites;
  await proxy.configureDeployment(withoutAuthority, push);
  assert.equal(pairedWrites, writesBeforeMaterialAdoption);
  assert.equal(resolved, 1);
  const requiresRetirement = { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" };
  const notify = (recipient?: { agentId: string; revisionId: string }) =>
    proxy.notifyCredentialUpdated(
      {
        sourceRef: deployment.bindings[0]!.sourceRef,
        ...(recipient === undefined ? {} : { recipient }),
      },
      async () => assert.fail("Static Box refresh must never resolve fresh material"),
      context.signal,
    );
  await assert.rejects(notify(), requiresRetirement);
  await assert.rejects(
    notify({ agentId: context.revision.agentId, revisionId: context.revision.id }),
    requiresRetirement,
  );
  await notify({ agentId: "agt_other", revisionId: "rev_other" });
  await t.test(
    "notifyCredentialUpdated verifies the guarded Namespace before scanning",
    async (t) => {
      const drifted = structuredClone(commissioned);
      drifted.metadata!.uid = randomUUID();
      resources.set(key(commissioned), drifted);
      t.after(() => {
        resources.set(key(commissioned), commissioned);
      });
      await assert.rejects(
        notify({ agentId: "agt_other", revisionId: "rev_other" }),
        /Stock tenant identity/,
      );
    },
  );
  await t.test(
    "stagedScope passes through sibling non-stock Namespaces even when guarded Namespace drifts",
    async (t) => {
      const drifted = structuredClone(commissioned);
      drifted.metadata!.uid = randomUUID();
      resources.set(key(commissioned), drifted);
      t.after(() => {
        resources.set(key(commissioned), commissioned);
      });
      const siblingId = "ns_99999999-9999-4999-8999-999999999999";
      const siblingScope = await driver.stagedScope(siblingId, context.signal);
      assert.equal(siblingScope.namespace, kubernetesNamespaceName(siblingId));
      await siblingScope.verifyNamespace(context.signal);
    },
  );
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
  await withSimulatedVersionDrift(async () => {
    await assert.rejects(driver.activateStagedHarness(context), /credential version changed/);
    assert.equal(resources.has(releaseKey), false);
  });
  // The target was ready when checked. A same-version change must still stop release.
  const original = resources.get(materialKey)!;
  resources.set(materialKey, substitute(original as V1Secret));
  await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
  resources.set(materialKey, original);
  assert.equal(resources.has(releaseKey), false);
  // Simulate a committed release with a lost acknowledgement. Recovery must
  // check the material too, even though it need not write a second release.
  const lostRelease = t.mock.method(kubernetes, "create", async (ref: KubernetesObject) => {
    assert.equal(key(ref), releaseKey);
    create(ref);
    throw new Error("Release reply lost");
  });
  await assert.rejects(driver.activateStagedHarness(context), /Release reply lost/);
  lostRelease.mock.restore();
  receipt = { ...report, released: true };
  // A fresh TokenService can verify the held material from durable inputs.
  // Recovery must not depend on remembering the key used during creation.
  const recovered = await startController();
  const recoveredOwner = recovered.selectedDriver("token_service");
  assert.ok(recoveredOwner instanceof OCCTokenServiceDriver);
  const recoveryChecks = t.mock.method(recoveredOwner, "verifyStaticProjection");
  const committed = resources.get(releaseKey);
  assert.ok(committed);
  await withSimulatedVersionDrift(async () => {
    await assert.rejects(driver.activateStagedHarness(context), /credential version changed/);
    assert.equal(recoveryChecks.mock.callCount(), 1);
    assert.equal(resources.get(releaseKey), committed);
  });
  resources.set(materialKey, substitute(original as V1Secret));
  await assert.rejects(driver.activateStagedHarness(context), invalidDelivery);
  assert.equal(resources.get(releaseKey), committed);
  resources.set(materialKey, original);
  const writesBeforeReleaseAdoption = pairedWrites;
  await driver.activateStagedHarness(withoutAuthority);
  assert.equal(pairedWrites, writesBeforeReleaseAdoption);
  assert.equal(resources.get(releaseKey), committed);
  assert.equal(resolved, 1);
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
          const secret: V1Secret = await readSecret(request);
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
      const writesOnPairedClient = pairedWrites;
      // Ready-status read reuses the maintenance verdict and performs zero writes through either client.
      assert.deepEqual(
        await compute.observeCredentialDeployment(revision, new AbortController().signal),
        { state: "ready" },
      );
      assert.equal(fixture.writes.length, writes);
      assert.equal(pairedWrites, writesOnPairedClient);
      await assert.rejects(
        compute.observeCredentialDeployment(
          { ...revision, compute: { ...revision.compute, id: "other-compute" } },
          new AbortController().signal,
        ),
        /another Compute Driver/,
      );
      // A Terminating Namespace returns undefined instead of evaluating the deployment as failed.
      const readNamespace = fixture.clients.core.readNamespace as (request: {
        name: string;
      }) => Promise<Record<string, unknown>>;
      const statusSpy = t.mock.method(proxy, "getDeploymentStatus");
      Object.assign(fixture.clients.core, {
        async readNamespace(request: { name: string }) {
          return {
            ...(await readNamespace(request)),
            status: { phase: "Terminating" },
          };
        },
      });
      try {
        assert.equal(
          await compute.observeCredentialDeployment(revision, new AbortController().signal),
          undefined,
        );
        assert.equal(statusSpy.mock.callCount(), 0);
      } finally {
        Object.assign(fixture.clients.core, { readNamespace });
        statusSpy.mock.restore();
      }
      // Execution admission, Proxy ownership, registration, and pairing are enforced before reading.
      for (const [badRevision, expectedError] of [
        [{ ...revision, credentialSources: [] }, /Invalid staged credential deployment admission/],
        [
          {
            ...revision,
            credentialDeployment: {
              ...revision.credentialDeployment!,
              proxyDriverId: "other-proxy",
            },
          },
          DependencyUnavailableError,
        ],
        [
          {
            ...revision,
            credentialDeployment: {
              ...revision.credentialDeployment!,
              driver: {
                ...revision.credentialDeployment!.driver,
                configurationId: sha256Hex("other-configuration"),
              },
            },
          },
          /pinned to another staged Driver registration/,
        ],
      ] as const) {
        await assert.rejects(
          compute.observeCredentialDeployment(badRevision, new AbortController().signal),
          expectedError,
        );
      }
      // An unpaired Strands Box Proxy with the exact same driver registration is rejected.
      const unpairedSandbox = new StrandsBoxSandboxDriver(stagedOptions, {
        ...managedBoxSelection,
        id: driver.id,
      });
      const unpairedProxy = new StrandsBoxCredentialProxyDriver(unpairedSandbox);
      const savedDelivery = Reflect.get(compute, "credentialDeliveryRegistration") as
        { ref: unknown; require: (capability: string) => unknown } | undefined;
      assert.ok(savedDelivery);
      Reflect.set(compute, "credentialDeliveryRegistration", {
        ref: savedDelivery.ref,
        require: (capability: string) =>
          capability === "credential_proxy" ? unpairedProxy : savedDelivery.require(capability),
      });
      try {
        await assert.rejects(
          compute.observeCredentialDeployment(revision, new AbortController().signal),
          DependencyUnavailableError,
        );
      } finally {
        Reflect.set(compute, "credentialDeliveryRegistration", savedDelivery);
      }
      // StrandsBoxCredentialProxyDriver.getDeploymentStatus enforces requireDeployment.
      await assert.rejects(
        proxy.getDeploymentStatus(
          {
            ...context,
            revision: {
              ...revision,
              credentialDeployment: {
                ...revision.credentialDeployment!,
                proxyDriverId: "other-proxy",
              },
            },
          },
          expected,
        ),
        /does not match the admitted execution/,
      );
      await assert.rejects(
        proxy.getDeploymentStatus(context, {
          ...expected,
          targetRef: { ...expected.targetRef, agentId: "other-agent" },
        }),
        /does not match the admitted execution/,
      );
      await assert.rejects(
        proxy.getDeploymentStatus(context, {
          ...expected,
          targetRef: { ...expected.targetRef, sandboxId: "" },
        }),
        /does not match the admitted execution/,
      );
      assert.equal(fixture.writes.length, writes);
      assert.equal(pairedWrites, writesOnPairedClient);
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
  await t.test("a retiring Source blocks an otherwise valid release", async () => {
    const deleting = await store.transact(({ credentialSources }) =>
      credentialSources.markCredentialSourceDeleting(staged.namespace.id, sourceId),
    );
    assert.equal(deleting?.state, "deleting");
    await assert.rejects(proxy.getDeploymentStatus(context, expected), ResourceStateConflictError);
    await assert.rejects(driver.activateStagedHarness(context), ResourceStateConflictError);
    assert.equal(resources.get(releaseKey), release);
  });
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
  await t.test(
    "dedicated-key stockNamespace enforces Namespace drift on provisionHarness and listenerCertificate",
    async (t) => {
      const dedicated = await preparedHarnessFixture();
      const dedicatedOptions = {
        ...stagedOptions,
        kubernetes: {
          ...stagedOptions.kubernetes,
          stockLauncher: { namespace: dedicated.context.namespace.name },
        },
      };
      const dedicatedDriver = new StrandsBoxSandboxDriver(dedicatedOptions, {
        ...managedBoxSelection,
        managed: false,
        id: dedicated.context.revision.sandboxDriverId ?? deployment.driver.id,
        authentication: { mode: "inCluster" },
        routing: gatewayRouting,
        dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
        stockNamespace,
      });
      const dedicatedStore = createStrandsBoxKubernetesStore();
      dedicatedStore.resources.set(key(commissioned), commissioned);
      const dedicatedName = dedicatedDriver.harnessResource(dedicated.context).resourceName;
      const dedicatedPodUid = randomUUID();
      const dedicatedDir = await temporaryDirectory(t, "oce-box-dedicated-");
      const dedicatedTls = createListenerTls(
        dedicatedDir,
        dedicatedPodUid,
        dedicatedName,
        dedicated.context.namespace.name,
      );
      const dedicatedPort = await listen(
        t,
        createServer(dedicatedTls, (_req, res) => {
          res.end(JSON.stringify({ state: "starting" }));
        }),
      );
      const dedicatedServiceAddress = Reflect.get(dedicatedDriver, "harnessServiceAddress").bind(
        dedicatedDriver,
      );
      Object.assign(dedicatedDriver, {
        observer: Promise.resolve(dedicatedStore.client),
        harnessServiceAddress: async (...args: unknown[]) => {
          await dedicatedServiceAddress(...args);
          return "localhost:" + dedicatedPort;
        },
        endpointAddresses: async () => [{ cidr: "192.0.2.1/32", port: 443 }],
        gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
      });
      const dedicatedContext = {
        ...dedicated.context,
        kubernetes: dedicatedStore.client,
        signal: new AbortController().signal,
        transportToken,
      };
      const dedicatedTransport = dedicated.context.requirements.environment.find(
        (entry) => entry.name === "APP_SERVER_TOKEN",
      );
      assert.ok(dedicatedTransport && "valueFrom" in dedicatedTransport);
      dedicatedStore.create({
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
          labels: {
            "openclaw.dev/namespace": dedicated.context.namespace.id,
            "openclaw.dev/agent": dedicated.context.revision.agentId,
            "openclaw.dev/revision": dedicated.context.revision.id,
          },
          namespace: dedicated.context.namespace.name,
          name: dedicatedTransport.valueFrom.secretKeyRef.name,
        },
        data: {
          [dedicatedTransport.valueFrom.secretKeyRef.key]:
            Buffer.from(transportToken).toString("base64"),
        },
      } as KubernetesObject);

      const drifted = structuredClone(commissioned);
      drifted.metadata!.uid = randomUUID();
      dedicatedStore.resources.set(key(commissioned), drifted);
      await assert.rejects(
        dedicatedDriver.provisionHarness(dedicatedContext),
        (error: unknown) =>
          error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
      );
      assert.equal(dedicatedStore.resources.has("Deployment/" + dedicatedName), false);

      dedicatedStore.resources.set(key(commissioned), commissioned);
      const dedicatedRef = await dedicatedDriver.provisionHarness(dedicatedContext);
      const dedicatedDeployment = dedicatedStore.resources.get("Deployment/" + dedicatedName);
      assert.ok(dedicatedDeployment?.metadata?.uid);
      const dedicatedRs = {
        apiVersion: "apps/v1",
        kind: "ReplicaSet",
        name: "dedicated-rs",
        uid: randomUUID(),
        controller: true,
      };
      dedicatedStore.resources.set("ReplicaSet/" + dedicatedRs.name, {
        metadata: {
          uid: dedicatedRs.uid,
          ownerReferences: [
            {
              ...dedicatedRs,
              kind: "Deployment",
              name: dedicatedName,
              uid: dedicatedDeployment.metadata.uid,
            },
          ],
        },
      });
      const dedicatedPod = {
        metadata: {
          name: "dedicated-launcher",
          uid: dedicatedPodUid,
          ownerReferences: [dedicatedRs],
        },
        status: {
          conditions: [{ type: "Ready", status: "True" }],
          initContainerStatuses: [
            {
              name: "initialize-listener",
              state: { terminated: { exitCode: 0, message: dedicatedTls.cert } },
            },
          ],
        },
      };
      dedicatedStore.pods.push(dedicatedPod);
      assert.equal(dedicatedRef.resourceName, dedicatedName);

      dedicatedStore.resources.set(key(commissioned), drifted);
      await assert.rejects(
        dedicatedDriver.harnessStatus(dedicatedContext),
        (error: unknown) =>
          error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
      );
      assert.equal(dedicatedStore.resources.has(`ConfigMap/${dedicatedName}-listener`), false);

      dedicatedStore.resources.set(key(commissioned), commissioned);
      assert.deepEqual(await dedicatedDriver.harnessStatus(dedicatedContext), {
        state: "starting",
      });
      assert.equal(dedicatedStore.resources.has(`ConfigMap/${dedicatedName}-listener`), true);
    },
  );
});

test("staged Box renews rotating GitHub App tokens in-place via refresh Secret with CAS concurrency", async (t) => {
  const { fixture, staged, stagedOptions, sourceId, configurationId, deployment } =
    await stagedStockFixture();
  const repoSourceId = "cs_" + randomUUID();
  const secondRotatingSourceId = "cs_" + randomUUID();
  const namespaceId = staged.revision.namespaceId;
  const namespaceUid = randomUUID();
  const stockNamespace = StockKubernetesNamespace.from(
    routedOptions({
      stockTenantAdmission: {
        namespaceId,
        namespaceName: kubernetesNamespaceName(namespaceId),
        namespaceUid,
        policyVersion: "v1.36",
      },
    }),
  );
  assert.ok(stockNamespace);
  const driver = new StrandsBoxSandboxDriver(stagedOptions, {
    ...managedBoxSelection,
    id: deployment.driver.id,
    stockNamespace,
  });
  driver.workspaceNodePeerLabels = async () => undefined;
  const proxy = new StrandsBoxCredentialProxyDriver(driver);
  const git = stockGitAccess(staged.revision, repoSourceId, {
    access: "write",
    api: [githubPullRequestCreationRequest("acme/app")],
  });
  const multiDeployment = git.credentialDeployment;
  const multiStaged = { ...staged, revision: { ...staged.revision, ...git } };

  const { resourceName: name, namespaceName: namespace } = driver.harnessResource(multiStaged);
  const transportToken = "synthetic-transport";
  const podUid = randomUUID();
  const directory = await temporaryDirectory(t, "oce-box-multi-");
  const tls = createListenerTls(directory, podUid, name, namespace);
  let receipt: unknown;
  const port = await listen(
    t,
    createServer(tls, (_req, res) => {
      res.end(JSON.stringify({ state: "starting", staged: receipt }));
    }),
  );
  let createConflicts = 0;
  let patchConflicts = 0;
  let onRefreshRead: (() => Promise<void>) | undefined;
  let onNamespaceRead: (() => void) | undefined;
  const {
    client: kubernetes,
    resources,
    pods,
    create,
    patch,
    creates,
    patches,
  } = createStrandsBoxKubernetesStore({
    guardedCreate: true,
    onDuplicateCreate: "conflict",
    patchMode: "replace",
    hooks: {
      afterReadSnapshot(id) {
        if (id === `Namespace/${namespace}`) {
          onNamespaceRead?.();
        }
        if (id === `Secret/${name}-refresh` && onRefreshRead) {
          return onRefreshRead();
        }
        return undefined;
      },
      onCreateConflict: () => {
        createConflicts += 1;
      },
      onPatchConflict: () => {
        patchConflicts += 1;
      },
    },
  });
  const commissioned: V1Namespace = fixture.read("Namespace", namespace);
  assert.ok(commissioned.metadata?.labels);
  commissioned.metadata.uid = namespaceUid;
  Object.assign(commissioned.metadata.labels, {
    "kubernetes.io/metadata.name": namespace,
    "pod-security.kubernetes.io/enforce": "baseline",
    "pod-security.kubernetes.io/enforce-version": "v1.36",
    "pod-security.kubernetes.io/audit-version": "v1.36",
    "pod-security.kubernetes.io/warn-version": "v1.36",
  });
  const namespaceKey = `Namespace/${namespace}`;
  resources.set(namespaceKey, commissioned);
  const serviceAddress = Reflect.get(driver, "harnessServiceAddress").bind(driver);
  Object.assign(driver, {
    observer: Promise.resolve(kubernetes),
    harnessServiceAddress: async (...args: unknown[]) => {
      await serviceAddress(...args);
      return "localhost:" + port;
    },
    gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
  });
  const context = {
    ...multiStaged,
    dispatchStagedWrite: allowStagedWrite,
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

  // Crash after writing the immutable launch inputs. A retry must preserve
  // both a verified bot and the absence of a bot without trusting stored code.
  const bot = { name: "box-app[bot]", email: "123+box-app[bot]@users.noreply.github.com" };
  for (const identity of [bot, undefined]) {
    const interrupted = createStrandsBoxKubernetesStore({
      initial: resources.values(),
      hooks: {
        beforeCreate(resource) {
          if (resource.kind === "Service") {
            throw new Error("Worker interrupted");
          }
        },
      },
    });
    const request = { ...context, kubernetes: interrupted.client };
    await assert.rejects(
      driver.provisionStagedHarness({ ...request, resolveGitCommitIdentity: async () => identity }),
      /Worker interrupted/,
    );
    delete interrupted.hooks.beforeCreate;
    const map = interrupted.resources.get("ConfigMap/" + name) as V1ConfigMap;
    const original = map.data!["workload.json"]!;
    const manifest = JSON.parse(original);
    assert.equal(Object.hasOwn(manifest.environment, "OCE_GIT_COMMIT_IDENTITY"), !!identity);
    const retry = () =>
      driver.provisionStagedHarness({
        ...request,
        resolveGitCommitIdentity: async () => assert.fail("A retry must not look up the bot again"),
      });
    map.data!["workload.json"] = JSON.stringify({ ...manifest, command: ["unexpected"] });
    await assert.rejects(retry(), /ConfigMap differs/);
    assert.ok(!interrupted.resources.has("Deployment/" + name));
    map.data!["workload.json"] = original;
    await retry();
    assert.ok(interrupted.resources.has("Deployment/" + name));
  }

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
  const currentVersions: Record<string, string> = {
    [sourceId]: modelVer,
    [repoSourceId]: repoVer,
  };
  let sourceExpiry = "2026-12-01T01:00:00.000Z";
  const deadline = Date.parse(sourceExpiry);
  let now = deadline - 1;
  let expireAtDispatch = false;
  let deliveryPending = false;
  let custodyDeadline: string | undefined;
  t.mock.method(Date, "now", () => now);
  proxy.bindProjectionVerifier(async (source, projected) => ({
    version: currentVersions[source.sourceRef.id] === projected.version ? "current" : "changed",
    ...(source.sourceRef.id === repoSourceId && projected.version !== repoVer
      ? { gitDelivery: { version: repoVer, pending: deliveryPending } }
      : {}),
    ...(source.sourceRef.id === repoSourceId && projected.version === repoVer
      ? { expiresAt: sourceExpiry }
      : custodyDeadline && source.sourceRef.id === repoSourceId
        ? { expiresAt: custodyDeadline }
        : {}),
    checkSelection: () => {
      if (expireAtDispatch && source.sourceRef.id === repoSourceId) {
        now = custodyDeadline ? Date.parse(custodyDeadline) : deadline;
      }
      return undefined;
    },
  }));

  const modelKey = "sk-synthetic-model-key-1234";
  const repoToken = "ghs_initial_github_token_1234";
  const configureInput = {
    ...expected,
    bindings: [
      {
        bindingRef: multiDeployment.bindings[0]!.bindingRef,
        resolveCredential: async () => ({
          credential: modelKey,
          version: modelVer,
        }),
      },
      {
        bindingRef: multiDeployment.bindings[1]!.bindingRef,
        resolveCredential: async () => ({
          credential: repoToken,
          version: repoVer,
          expiresAt: sourceExpiry,
        }),
      },
    ],
  };
  // Box releases one immutable seed. Even a valid model cannot be resolved
  // if the repository is missing or replaced by a duplicate model binding.
  const model = configureInput.bindings[0]!;
  const unexpected = t.mock.fn(model.resolveCredential);
  const supplied = { ...model, resolveCredential: unexpected };
  for (const bindings of [[supplied], [supplied, supplied]]) {
    await assert.rejects(
      proxy.configureDeployment(context, { ...configureInput, bindings }),
      /does not match the admitted execution/u,
    );
  }
  assert.equal(unexpected.mock.callCount(), 0);
  assert.equal(resources.has("Secret/" + name + "-material"), false);
  const { credentialProjections } = await proxy.configureDeployment(context, configureInput);

  const data = (resources.get("ConfigMap/" + name) as V1ConfigMap).data!;
  const materialSecret = resources.get("Secret/" + name + "-material") as V1Secret;
  const material = Buffer.from(materialSecret.data!["material.json"]!, "base64");
  const materialPayload: { deliveries: { sourceId: string; expiresAt?: string }[] } = JSON.parse(
    material.toString("utf8"),
  );
  // Project the controller's initial Secret once. The same launcher must stay held
  // across the expiry checks and recover the committed release after the lost reply.
  const materialPath = directory + "/material.json";
  const releasePath = directory + "/release";
  writeFileSync(materialPath, material, { mode: 0o600 });
  const target = JSON.parse(data["workload.json"]!).stockStaged;
  const listener = stockStage(target);
  const frames: string[] = [];
  const sent = Promise.withResolvers<void>();
  const control = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      frames.push(chunk.toString());
      sent.resolve();
      done();
    },
  });
  const abort = new AbortController();
  const pending = holdStockCredentials(
    control,
    target,
    podUid,
    data["box.toml"]!,
    data["policy.dw"]!,
    materialPath,
    releasePath,
    AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
  );
  t.after(async () => {
    abort.abort();
    control.destroy();
    await pending.catch(() => undefined);
  });
  await Promise.race([
    sent.promise,
    pending.then(() => assert.fail("launcher returned before release")),
  ]);
  assert.equal(frames.length, 1);
  assert.ok(listener.consume(JSON.parse(frames[0]!)));
  const report = (await listener.status(() => ({ state: "starting" }))).staged;
  assert.equal(report.released, false);
  receipt = report;
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  await driver.prepareStagedHarness(context, credentialProjections);
  // A later revision starts from the Source's existing token, so a scheduled renewal can
  // land while its launcher is held. The unexpired seed can still be released.
  const seedVersion = repoVer;
  repoVer = randomUUID();
  currentVersions[repoSourceId] = repoVer;
  deliveryPending = true;
  assert.deepEqual(await proxy.getDeploymentStatus(context, expected), { state: "ready" });
  await driver.prepareStagedHarness(context, credentialProjections);
  // The renewed seed's own expiry is the release deadline, also when the clock
  // reaches it between the observation and the final owner check.
  expireAtDispatch = true;
  await assert.rejects(driver.activateStagedHarness(context), {
    code: "CREDENTIAL_ACTIVATION_PENDING",
  });
  assert.equal(resources.has("ConfigMap/" + name + "-release"), false);
  expireAtDispatch = false;
  // Custody that still holds the seed's bytes under the new version gives its own earlier
  // deadline: ready before it, the old failure at it, and it bounds the dispatch.
  custodyDeadline = new Date(deadline - 60_000).toISOString();
  now = deadline - 60_000;
  assert.deepEqual(await proxy.getDeploymentStatus(context, expected), {
    state: "failed",
    code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
  });
  await assert.rejects(
    proxy.configureDeployment(context, configureInput),
    (error: unknown) =>
      error instanceof CredentialDeploymentFailedError &&
      error.code === "CREDENTIAL_SOURCE_VERSION_CHANGED",
  );
  now = deadline - 60_001;
  assert.deepEqual(await proxy.getDeploymentStatus(context, expected), { state: "ready" });
  expireAtDispatch = true;
  await assert.rejects(driver.activateStagedHarness(context), {
    code: "CREDENTIAL_ACTIVATION_PENDING",
  });
  assert.equal(resources.has("ConfigMap/" + name + "-release"), false);
  expireAtDispatch = false;
  custodyDeadline = undefined;
  now = deadline - 1;
  repoVer = seedVersion;
  currentVersions[repoSourceId] = seedVersion;
  deliveryPending = false;
  const releaseKey = "ConfigMap/" + name + "-release";
  const expired = { code: "CREDENTIAL_ACTIVATION_PENDING" };
  // Even a matching held receipt cannot authorize a fresh release at or after
  // the effective deadline, including a clock tick during the final owner check.
  for (const instant of [deadline, deadline + 1]) {
    now = instant;
    await assert.rejects(driver.activateStagedHarness(context), expired);
    assert.equal(resources.has(releaseKey), false);
  }
  now = deadline - 1;
  expireAtDispatch = true;
  await assert.rejects(driver.activateStagedHarness(context), expired);
  assert.equal(resources.has(releaseKey), false);
  expireAtDispatch = false;

  // A forged later deadline with unchanged version and value is not authority.
  now = deadline - 1;
  const materialBytes = materialSecret.data!["material.json"]!;
  const repo = materialPayload.deliveries.find((entry) => entry.sourceId === repoSourceId);
  assert.ok(repo);
  repo.expiresAt = new Date(deadline + 60_000).toISOString();
  materialSecret.data!["material.json"] = Buffer.from(JSON.stringify(materialPayload)).toString(
    "base64",
  );
  await assert.rejects(driver.activateStagedHarness(context), ResourceStateConflictError);
  assert.equal(resources.has(releaseKey), false);
  materialSecret.data!["material.json"] = materialBytes;

  // The valid release was committed just before expiry, but its reply was lost.
  // The same held launcher can recover that exact release after expiry.
  const lost = t.mock.method(kubernetes, "create", (ref: KubernetesObject) => {
    create(ref);
    throw new Error("lost release reply");
  });
  await assert.rejects(driver.activateStagedHarness(context), /lost release reply/);
  lost.mock.restore();
  const release = resources.get(releaseKey);
  assert.ok(release);
  now = deadline;
  await driver.activateStagedHarness(context);
  assert.equal(resources.get(releaseKey), release);
  assert.equal(frames.length, 1);
  writeFileSync(releasePath, (release as V1ConfigMap).data!.release!, { mode: 0o600 });
  const { env, credsd: rotating } = await pending;
  assert.equal(frames.length, 2);
  assert.ok(listener.consume(JSON.parse(frames[1]!)));
  const released = (await listener.status(() => ({ state: "starting" }))).staged;
  assert.equal(released.released, true);
  // Once the launcher flips released before activation re-enters configureDeployment, a
  // pending renewal must not refuse configuration so getDeploymentStatus classifies pending;
  // a terminally expired/changed projection must throw CredentialDeploymentFailedError.
  {
    const savedReceipt = receipt;
    const savedNow = now;
    receipt = released;
    now = deadline - 1;
    repoVer = randomUUID();
    currentVersions[repoSourceId] = repoVer;
    deliveryPending = true;
    assert.deepEqual(
      (await proxy.configureDeployment(context, configureInput)).credentialProjections,
      credentialProjections,
    );
    assert.deepEqual(await proxy.getDeploymentStatus(context, expected), { state: "pending" });
    deliveryPending = false;
    now = deadline;
    await assert.rejects(
      proxy.configureDeployment(context, configureInput),
      (error: unknown) =>
        error instanceof CredentialDeploymentFailedError &&
        error.code === "CREDENTIAL_SOURCE_VERSION_CHANGED",
    );
    repoVer = seedVersion;
    currentVersions[repoSourceId] = seedVersion;
    now = savedNow;
    receipt = savedReceipt;
  }
  // Compare secret-bearing results as booleans to keep values out of failure output.
  assert.ok(isDeepStrictEqual(env, { OPENAI_API_KEY: modelKey }));
  const initial = { version: repoVer, value: repoToken, expiresAt: sourceExpiry };
  assert.ok(
    isDeepStrictEqual(rotating, [
      {
        credential: "github_git",
        sourceId: repoSourceId,
        rotating: true,
        format: "github_basic",
        initial,
      },
      {
        credential: "github_api",
        sourceId: repoSourceId,
        rotating: true,
        format: "bearer",
        initial,
      },
    ]),
  );
  receipt = released;
  await driver.activateStagedHarness(context);

  // The lost reply delayed daemon startup until the seed's exact expiry.
  // Keep this daemon running as the same revision receives replacement Secrets.
  const refreshPath = directory + "/tokens.json";
  const daemon = await startStockCredsd({
    socketPath: await credsdSocketPath(t),
    refreshPath,
    credentials: rotating,
  });
  t.after(() => daemon.close());
  const rpc = credsdClient(daemon.socketPath);
  const project = (secret: V1Secret) => {
    const bytes = Buffer.from(secret.data!["tokens.json"]!, "base64");
    writeFileSync(refreshPath + ".next", bytes, { mode: 0o600 });
    renameSync(refreshPath + ".next", refreshPath);
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new Error("Invalid projected refresh Secret");
    }
  };
  const expectToken = (
    actual: unknown,
    expected: typeof initial,
    message = "Unexpected projected token",
  ) => {
    assert.ok(isDeepStrictEqual(actual, expected), message);
  };
  const expiredToken = {
    code: -32000,
    message: "Credential expired",
    data: { code: "REAUTH_REQUIRED" },
  };
  const expectCredentials = async (value?: string) => {
    for (const credential of ["github_git", "github_api"]) {
      const reply = await rpc({ method: "credential/get", params: { credential } });
      const expected =
        value === undefined
          ? { error: expiredToken }
          : {
              result: {
                material: {
                  type: "access_token",
                  token: credential === "github_git" ? `x-access-token:${value}` : value,
                  token_type: "Bearer",
                },
                expires_at: credsdLease(sourceExpiry, now),
              },
            };
      assert.ok(
        isDeepStrictEqual(reply, { jsonrpc: "2.0", id: 1, ...expected }),
        credential +
          (value === undefined
            ? " should require reauthentication"
            : " should serve the current token"),
      );
    }
  };
  await expectCredentials();

  // Rotating renewal fails closed if no renewalAuthorizer is bound.
  sourceExpiry = "2026-12-01T02:00:00.000Z";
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

  // Add a second rotating Source entry to the projected workload manifest to exercise
  // concurrent multi-Source refresh CAS across 409 AlreadyExists and 409 resourceVersion races.
  const configMap = resources.get("ConfigMap/" + name) as V1ConfigMap;
  const originalWorkloadJson = configMap.data!["workload.json"]!;
  const manifestWithSecondRotating = JSON.parse(originalWorkloadJson) as {
    stockStaged: { sources: Record<string, unknown>[] };
  };
  manifestWithSecondRotating.stockStaged.sources.push({
    sourceId: secondRotatingSourceId,
    bindingRef: "repository-secondary",
    environment: "SECOND_ROTATING_TOKEN",
    presentation: "github_repository",
    rotating: true,
    credsd: ["github_secondary"],
  });
  configMap.data!["workload.json"] = JSON.stringify(manifestWithSecondRotating);

  let renewalAllowed = true;
  let renewalAuthChecks = 0;
  proxy.bindRenewalAuthorizer(async () => {
    renewalAuthChecks += 1;
    return renewalAllowed;
  });
  const twoReaderBarrier = () => {
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      arrived += 1;
      if (arrived === 2) {
        onRefreshRead = undefined;
        release();
        return;
      }
      await gate;
    };
  };

  let secondRotatingVer = randomUUID();
  const secondRotatingRef = {
    kind: "credential_source" as const,
    namespaceId,
    id: secondRotatingSourceId,
  };
  async function checkRenewalPod(operation: "create" | "patch") {
    for (const change of ["replacement", "disappearance"]) {
      await t.test(`-refresh ${operation} refuses Pod ${change} during resolution`, async (t) => {
        const original = pods.slice();
        const before = structuredClone(resources.get(refreshKey));
        assert.equal(before !== undefined, operation === "patch");
        t.after(() => {
          pods.splice(0, pods.length, ...original);
          if (before) {
            resources.set(refreshKey, before);
          } else {
            resources.delete(refreshKey);
          }
        });
        let resolved = 0;
        const attempt = proxy.notifyCredentialUpdated(
          { sourceRef: multiDeployment.bindings[1]!.sourceRef },
          async () => {
            resolved += 1;
            const replacement = structuredClone(pod);
            replacement.metadata.uid = randomUUID();
            pods.splice(0, pods.length, ...(change === "replacement" ? [replacement] : []));
            return { credential: randomUUID(), version: randomUUID(), expiresAt: sourceExpiry };
          },
          context.signal,
        );
        const result = await attempt.then(
          () => undefined,
          (error: unknown) => error,
        );
        assert.equal(resolved, 1);
        assert.ok(isDeepStrictEqual(before, resources.get(refreshKey)), "refresh Secret changed");
        assert.ok(
          result instanceof Error && /original Box Pod cannot receive/.test(result.message),
        );
      });
    }
  }
  async function checkFinalRenewalAuthority(operation: "create" | "patch") {
    await t.test(
      `-refresh ${operation} refuses authority lost during final Namespace read`,
      async (t) => {
        const before = structuredClone(resources.get(refreshKey));
        assert.equal(before !== undefined, operation === "patch");
        const created = creates.length;
        const patched = patches.length;
        let resolved = false;
        let withdrew = false;
        t.after(() => {
          onNamespaceRead = undefined;
          renewalAllowed = true;
          if (before) {
            resources.set(refreshKey, before);
          } else {
            resources.delete(refreshKey);
          }
        });
        // The Pod and Namespace stay valid. Only authorization changes while the
        // final asynchronous read completes, as with Stop, withdrawal or IAM revocation.
        onNamespaceRead = () => {
          if (resolved) {
            renewalAllowed = false;
            withdrew = true;
          }
        };
        const result = await proxy
          .notifyCredentialUpdated(
            { sourceRef: multiDeployment.bindings[1]!.sourceRef },
            async () => {
              resolved = true;
              return { credential: randomUUID(), version: randomUUID(), expiresAt: sourceExpiry };
            },
            context.signal,
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        assert.equal(withdrew, true, "the final Namespace read must observe the authority change");
        assert.equal(
          creates.length,
          created,
          "renewal dispatched CREATE after authority was withdrawn",
        );
        assert.equal(
          patches.length,
          patched,
          "renewal dispatched PATCH after authority was withdrawn",
        );
        assert.deepEqual(resources.get(refreshKey), before);
        assert.ok(result instanceof Error);
        assert.equal(
          Reflect.get(result, "code"),
          "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
        );
      },
    );
  }
  await checkFinalRenewalAuthority("create");
  await checkRenewalPod("create");
  await t.test(
    "-refresh create refuses Namespace drift before resolve without minting",
    async (t) => {
      const drifted = structuredClone(commissioned);
      drifted.metadata!.uid = randomUUID();
      t.after(() => {
        onRefreshRead = undefined;
        resources.set(namespaceKey, commissioned);
      });
      onRefreshRead = async () => {
        resources.set(namespaceKey, drifted);
      };
      let resolveCalls = 0;
      await assert.rejects(
        proxy.notifyCredentialUpdated(
          { sourceRef: multiDeployment.bindings[1]!.sourceRef },
          async () => {
            resolveCalls += 1;
            return {
              credential: "ghs_must_not_be_minted_1234",
              version: repoVer,
              expiresAt: sourceExpiry,
            };
          },
          context.signal,
        ),
        (error: unknown) =>
          error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
      );
      assert.equal(resolveCalls, 0);
      assert.equal(resources.has(refreshKey), false);
    },
  );
  await t.test(
    "-refresh create refuses Namespace drift between resolve and Secret create",
    async (t) => {
      const drifted = structuredClone(commissioned);
      drifted.metadata!.labels!["pod-security.kubernetes.io/enforce"] = "privileged";
      t.after(() => {
        resources.set(namespaceKey, commissioned);
      });
      let resolveCalls = 0;
      await assert.rejects(
        proxy.notifyCredentialUpdated(
          { sourceRef: multiDeployment.bindings[1]!.sourceRef },
          async () => {
            resolveCalls += 1;
            resources.set(namespaceKey, drifted);
            return {
              credential: "ghs_drifted_before_create_1234",
              version: repoVer,
              expiresAt: sourceExpiry,
            };
          },
          context.signal,
        ),
        (error: unknown) =>
          error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
      );
      assert.equal(resolveCalls, 1);
      assert.equal(resources.has(refreshKey), false);
    },
  );
  onRefreshRead = twoReaderBarrier();
  await Promise.all([
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[1]!.sourceRef },
      async () => ({
        credential: "ghs_renewed_github_token_5678",
        version: repoVer,
        expiresAt: sourceExpiry,
      }),
      context.signal,
    ),
    proxy.notifyCredentialUpdated(
      { sourceRef: secondRotatingRef },
      async () => ({
        credential: "ghs_renewed_secondary_token_5678",
        version: secondRotatingVer,
        expiresAt: "2026-12-01T01:45:00.000Z",
      }),
      context.signal,
    ),
  ]);
  assert.equal(createConflicts, 1);
  assert.ok(resources.has(refreshKey));
  const afterConcurrentCreate = project(resources.get(refreshKey) as V1Secret);
  expectToken(afterConcurrentCreate.tokens[repoSourceId], {
    version: repoVer,
    value: "ghs_renewed_github_token_5678",
    expiresAt: "2026-12-01T02:00:00.000Z",
  });
  expectToken(afterConcurrentCreate.tokens[secondRotatingSourceId], {
    version: secondRotatingVer,
    value: "ghs_renewed_secondary_token_5678",
    expiresAt: "2026-12-01T01:45:00.000Z",
  });
  await expectCredentials(afterConcurrentCreate.tokens[repoSourceId].value);
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  await checkFinalRenewalAuthority("patch");
  await checkRenewalPod("patch");
  await t.test(
    "-refresh patch refuses Namespace drift between resolve and Secret patch",
    async (t) => {
      const beforePatch = structuredClone(resources.get(refreshKey) as V1Secret);
      const drifted = structuredClone(commissioned);
      drifted.metadata!.uid = randomUUID();
      t.after(() => {
        resources.set(namespaceKey, commissioned);
      });
      await assert.rejects(
        proxy.notifyCredentialUpdated(
          { sourceRef: multiDeployment.bindings[1]!.sourceRef },
          async () => {
            resources.set(namespaceKey, drifted);
            return {
              credential: "ghs_drifted_before_patch_1234",
              version: randomUUID(),
              expiresAt: "2026-12-01T02:15:00.000Z",
            };
          },
          context.signal,
        ),
        (error: unknown) =>
          error instanceof OwnershipFailure && /Stock tenant identity/.test(error.message),
      );
      assert.deepEqual(resources.get(refreshKey), beforePatch);
    },
  );

  // Concurrent patch race: both read the same resourceVersion before either writes.
  sourceExpiry = "2026-12-01T02:30:00.000Z";
  repoVer = randomUUID();
  secondRotatingVer = randomUUID();
  currentVersions[repoSourceId] = repoVer;
  onRefreshRead = twoReaderBarrier();
  await Promise.all([
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[1]!.sourceRef },
      async () => ({
        credential: "ghs_renewed_github_token_9012",
        version: repoVer,
        expiresAt: sourceExpiry,
      }),
      context.signal,
    ),
    proxy.notifyCredentialUpdated(
      { sourceRef: secondRotatingRef },
      async () => ({
        credential: "ghs_renewed_secondary_token_9012",
        version: secondRotatingVer,
        expiresAt: "2026-12-01T02:15:00.000Z",
      }),
      context.signal,
    ),
  ]);
  assert.equal(patchConflicts, 1);
  const updatedRefresh = project(resources.get(refreshKey) as V1Secret);
  expectToken(updatedRefresh.tokens[repoSourceId], {
    version: repoVer,
    value: "ghs_renewed_github_token_9012",
    expiresAt: "2026-12-01T02:30:00.000Z",
  });
  expectToken(updatedRefresh.tokens[secondRotatingSourceId], {
    version: secondRotatingVer,
    value: "ghs_renewed_secondary_token_9012",
    expiresAt: "2026-12-01T02:15:00.000Z",
  });
  await expectCredentials(updatedRefresh.tokens[repoSourceId].value);
  configMap.data!["workload.json"] = originalWorkloadJson;
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");

  // A manual delivery retry can resolve the old Git token before a rotation finishes,
  // then resume after the rotation has already delivered the new token.
  const sourceRef = multiDeployment.bindings[1]!.sourceRef;
  const savedRefresh = resources.get(refreshKey)!;
  const savedVersion = repoVer;
  const renewalExpiry: string = updatedRefresh.tokens[repoSourceId].expiresAt;
  resources.delete(refreshKey);
  for (const stage of ["create", "patch"]) {
    const older = {
      credential: "ghs_older_github_token_1234",
      version: randomUUID(),
      expiresAt: new Date(Date.parse(renewalExpiry) + 1).toISOString(),
    };
    const newer = {
      credential: randomUUID(),
      version: randomUUID(),
      expiresAt: renewalExpiry,
    };
    currentVersions[repoSourceId] = older.version;
    const resolveCurrent = async () => {
      if (currentVersions[repoSourceId] === older.version) {
        // Finish the competing rotation while this resolver holds the previous material.
        repoVer = newer.version;
        currentVersions[repoSourceId] = repoVer;
        await proxy.notifyCredentialUpdated(
          { sourceRef, version: newer.version },
          async () => newer,
          context.signal,
        );
        return older;
      }
      return newer;
    };
    await proxy.notifyCredentialUpdated({ sourceRef }, resolveCurrent, context.signal);
    const winner = resources.get(refreshKey) as V1Secret;
    const { tokens } = project(winner);
    expectToken(
      tokens[repoSourceId],
      { version: newer.version, value: newer.credential, expiresAt: newer.expiresAt },
      `A late ${stage} must not restore the older Git token`,
    );
    await expectCredentials(newer.credential);
    assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  }

  // Resume the multi-Source checks with the exact Secret and custody from before this race.
  resources.set(refreshKey, savedRefresh);
  repoVer = savedVersion;
  currentVersions[repoSourceId] = savedVersion;

  // Static Source update STILL requires runtime retirement and never calls resolve.
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: multiDeployment.bindings[0]!.sourceRef },
      async () => assert.fail("Static Box update must never resolve"),
      context.signal,
    ),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );

  const changed = { state: "failed", code: "CREDENTIAL_SOURCE_VERSION_CHANGED" };
  const status = () => proxy.getDeploymentStatus(context, expected);
  // A held launcher whose rotated seed has expired cannot be released.
  receipt = report;
  assert.deepEqual(await status(), changed);
  receipt = released;

  // An acknowledged refresh must match custody, even when the actual expiry has passed.
  const refresh = resources.get(refreshKey) as V1Secret;
  const encoded = refresh.data!["tokens.json"]!;
  const expiry = Date.parse(sourceExpiry);
  updatedRefresh.tokens[repoSourceId].expiresAt = new Date(expiry + 60_000).toISOString();
  refresh.data!["tokens.json"] = Buffer.from(JSON.stringify(updatedRefresh)).toString("base64");
  assert.deepEqual(await status(), changed);
  refresh.data!["tokens.json"] = encoded;
  now = expiry;
  assert.deepEqual(await status(), { state: "ready" });
  assert.equal(resources.get(releaseKey), release);
  now = deadline;

  // The observer's GET captures the old Secret. Delivery and acknowledgement finish
  // before that snapshot returns, so the second custody check sees no pending bit.
  const finalToken = randomUUID();
  for (const timing of ["mint during read", "already pending"]) {
    const previous = resources.get(refreshKey) as V1Secret;
    const mint = () => {
      repoVer = randomUUID();
      currentVersions[repoSourceId] = repoVer;
      deliveryPending = true;
    };
    if (timing === "already pending") {
      mint();
      // Neither a held launcher with an expired seed nor a changed static model can defer failure.
      receipt = report;
      assert.deepEqual(await status(), changed);
      receipt = released;
      currentVersions[sourceId] = randomUUID();
      assert.deepEqual(await status(), changed);
      currentVersions[sourceId] = modelVer;
    }
    const credential = timing === "already pending" ? finalToken : randomUUID();
    const deliver = () =>
      proxy.notifyCredentialUpdated(
        { sourceRef: multiDeployment.bindings[1]!.sourceRef },
        async () => ({ credential, version: repoVer, expiresAt: sourceExpiry }),
        context.signal,
      );
    onRefreshRead = async () => {
      onRefreshRead = undefined; // The writer's own CAS read must see the live Secret.
      if (timing === "mint during read") {
        mint();
      }
      await deliver();
      // A different recipient can still be waiting on this Source.
      assert.deepEqual(await status(), { state: "ready" });
      deliveryPending = false;
    };
    assert.deepEqual(await status(), { state: "pending" }, timing);
    assert.equal(onRefreshRead, undefined);
    assert.equal(deliveryPending, false);
    const live = resources.get(refreshKey) as V1Secret;
    const entry = project(live).tokens[repoSourceId];
    assert.ok(
      entry.version === repoVer && entry.value === credential && entry.expiresAt === sourceExpiry,
    );
    // Different versions with the same expiry must still replace both presentations.
    await expectCredentials(credential);
    assert.deepEqual(await status(), { state: "ready" });
    assert.equal(resources.get(releaseKey), release);

    if (timing === "already pending") {
      // The same stale bytes in a fresh, stable, acknowledged sample are terminal.
      const drifted = { ...live, data: previous.data };
      patch(drifted);
      assert.deepEqual(await status(), changed);
      await deliver();
      assert.deepEqual(await status(), { state: "ready" });
    }
  }

  // An expired held GitHub App token behind deliveryPending = true must report changed
  // rather than remaining pending indefinitely — including when custody shortened or closed
  // status.expiresAt earlier than the Pod's delivered expiresAt.
  const previousRepoVer = repoVer;
  repoVer = randomUUID();
  currentVersions[repoSourceId] = repoVer;
  deliveryPending = true;
  assert.deepEqual(await status(), { state: "pending" });
  custodyDeadline = new Date(now - 1_000).toISOString();
  assert.deepEqual(await status(), changed);
  custodyDeadline = undefined;
  assert.deepEqual(await status(), { state: "pending" });
  now = expiry;
  assert.deepEqual(await status(), changed);
  now = deadline;
  deliveryPending = false;
  repoVer = previousRepoVer;
  currentVersions[repoSourceId] = previousRepoVer;
  assert.deepEqual(await status(), { state: "ready" });

  // A single-attempt renewal runs two authorization checks (pre-resolve and pre-write), not three.
  renewalAuthChecks = 0;
  await proxy.notifyCredentialUpdated(
    { sourceRef: multiDeployment.bindings[1]!.sourceRef },
    async () => ({
      credential: finalToken,
      version: repoVer,
      expiresAt: sourceExpiry,
    }),
    context.signal,
  );
  assert.equal(renewalAuthChecks, 2);

  // A missing Pod, unreadable listener receipt, or terminating refresh Secret must fail with
  // DependencyUnavailableError before resolve() decrypts or mints credential material.
  const savedPods = pods.splice(0, pods.length);
  try {
    await assert.rejects(
      proxy.notifyCredentialUpdated(
        { sourceRef: multiDeployment.bindings[1]!.sourceRef },
        async () => assert.fail("Missing Pod must refuse before resolve()"),
        context.signal,
      ),
      { name: "DependencyUnavailableError" },
    );
  } finally {
    pods.push(...savedPods);
  }
  const listenerKey = "ConfigMap/" + name + "-listener";
  const savedListener = resources.get(listenerKey)!;
  resources.delete(listenerKey);
  try {
    await assert.rejects(
      proxy.notifyCredentialUpdated(
        { sourceRef: multiDeployment.bindings[1]!.sourceRef },
        async () => assert.fail("Missing listener receipt must refuse before resolve()"),
        context.signal,
      ),
      { name: "DependencyUnavailableError" },
    );
  } finally {
    resources.set(listenerKey, savedListener);
  }
  const refreshSecret = resources.get(refreshKey) as V1Secret;
  refreshSecret.metadata!.deletionTimestamp = new Date();
  try {
    await assert.rejects(
      proxy.notifyCredentialUpdated(
        { sourceRef: multiDeployment.bindings[1]!.sourceRef },
        async () => assert.fail("Terminating refresh Secret must refuse before resolve()"),
        context.signal,
      ),
      { name: "DependencyUnavailableError" },
    );
  } finally {
    delete refreshSecret.metadata!.deletionTimestamp;
  }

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
  const stored = Buffer.from(
    (resources.get(refreshKey) as V1Secret).data!["tokens.json"]!,
    "base64",
  );
  assert.ok(stored.equals(readFileSync(refreshPath)), "A refused renewal changed the refresh data");
  const afterLateRace = JSON.parse(stored.toString("utf8"));
  assert.equal(afterLateRace.tokens[repoSourceId].version, repoVer);
  assert.notEqual(afterLateRace.tokens[repoSourceId].version, racingVer);

  // Refusing a new renewal leaves the last delivered token usable only until its deadline.
  now = expiry - 1;
  await expectCredentials(finalToken);
  now = expiry;
  await expectCredentials();

  // Cleanup removes material, refresh, and release objects once Pod disappears.
  pods.pop();
  await driver.cleanup(context);
  assert.equal(resources.has("Secret/" + name + "-material"), false);
  assert.equal(resources.has(refreshKey), false);
  assert.equal(resources.has("ConfigMap/" + name + "-release"), false);
});

test("Strands Box staged repository revision skips OpenShell inspectedWorkspace check in KubernetesComputeDriver", async () => {
  const { staged, fixture, proxy, deployment } = await stagedStockFixture();
  const revision = {
    ...staged.revision,
    ...stockGitAccess(staged.revision, "cs_" + randomUUID(), { access: "read" }),
    gatewayManagedMode: false,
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

async function stagedDirectBox(t: TestContext, oauthCount: number, sharedOAuthId?: string) {
  const { staged, stagedOptions, sourceId, deployment } = await stagedStockFixture(
    undefined,
    sharedOAuthId
      ? {
          id: "rev_" + randomUUID(),
          agentId: "agt_" + randomUUID(),
          servicePrincipalId: "prn_" + randomUUID(),
          revision: 1,
        }
      : undefined,
  );
  const staticDirectId = "cs_" + randomUUID();
  const namespaceId = staged.revision.namespaceId;
  const stripeGet = {
    binary: "/**",
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/charges/**" },
  };
  const linearPost = {
    binary: "/**",
    host: "api.linear.app",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/graphql" },
  };
  const authorization = { header: "authorization" as const };
  const staticDirectBinding = {
    bindingRef: `credential_source:${staticDirectId}`,
    sourceRef: { kind: "credential_source" as const, namespaceId, id: staticDirectId },
    consumer: { kind: "credential_source" as const },
    projection: { environment: "STRIPE_API_KEY" },
  };
  const oauth = Array.from({ length: oauthCount }, (_, i) => {
    const id = i === 0 && sharedOAuthId ? sharedOAuthId : "cs_" + randomUUID();
    const binding = {
      bindingRef: `credential_source:${id}`,
      sourceRef: { kind: "credential_source" as const, namespaceId, id },
      consumer: { kind: "credential_source" as const },
      projection: {
        environment: i === 0 ? "LINEAR_TOKEN" : `LINEAR_TOKEN_${i}`,
      },
    };
    const request = {
      ...linearPost,
      requestPolicy: {
        ...linearPost.requestPolicy,
        path: i === 0 ? "/graphql" : `/tenant/${i}/graphql`,
      },
    };
    return { binding, request };
  });
  const directDeployment = {
    ...deployment,
    bindings: [
      deployment.bindings[0]!,
      {
        ...staticDirectBinding,
        injectionPolicy: { allowedRequests: [{ ...stripeGet, presentation: authorization }] },
      },
      ...oauth.map(({ binding, request }) => ({
        ...binding,
        injectionPolicy: { allowedRequests: [{ ...request, presentation: authorization }] },
      })),
    ],
    networkAccessPolicy: {
      allowed: [
        ...deployment.networkAccessPolicy.allowed,
        stripeGet,
        ...oauth.map(({ request }) => request),
      ],
    },
  };
  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.credentialSources![0]!.tokenServiceInstanceId;

  const driver = new StrandsBoxSandboxDriver(stagedOptions, {
    ...managedBoxSelection,
    id: deployment.driver.id,
  });
  const proxy = new StrandsBoxCredentialProxyDriver(driver);

  const podUid = randomUUID();
  const dir = await temporaryDirectory(t, "strands-direct-lifecycle-");
  const context = {
    ...staged,
    dispatchStagedWrite: allowStagedWrite,
    revision: {
      ...staged.revision,
      credentialDeployment: directDeployment,
      credentialSources: [
        { sourceId, sourceType: "static" as const, tokenServiceInstanceId },
        {
          sourceId: staticDirectId,
          sourceType: "static" as const,
          tokenServiceInstanceId,
          connectionTemplate: { id: "tpl_stripe", version: 1 },
        },
        ...oauth.map(({ binding }, i) => ({
          sourceId: binding.sourceRef.id,
          sourceType: "oauth2-refresh-token" as const,
          tokenServiceInstanceId,
          connectionTemplate: { id: i === 0 ? "tpl_linear" : `tpl_linear_${i}`, version: 1 },
        })),
      ],
    },
    signal: t.signal,
  };
  const { resourceName: name, namespaceName: namespace } = driver.harnessResource(context);
  const { key, cert } = createListenerTls(dir, podUid, name, namespace);

  const {
    client: objects,
    resources,
    pods,
    hooks,
  } = createStrandsBoxKubernetesStore({
    guardedCreate: true,
    onDuplicateCreate: "conflict",
    patchMode: "replace",
    resourceVersions: "monotonic",
    filterPodsByLabelSelector: true,
  });
  Object.assign(driver, {
    observer: Promise.resolve(objects),
    gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
  });

  let receipt: Record<string, unknown> | undefined;
  const server = createServer({ key, cert }, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        receipt
          ? { state: receipt.released ? "serving" : "starting", staged: receipt }
          : { state: "starting" },
      ),
    );
  });
  const port = await listen(t, server);
  Object.assign(driver, {
    harnessServiceAddress: async () => `localhost:${port}`,
  });

  const revisionLabels = {
    "openclaw.dev/namespace": namespaceId,
    "openclaw.dev/agent": context.revision.agentId,
    "openclaw.dev/revision": context.revision.id,
  };
  const transportEntry = context.requirements.environment.find(
    (entry) => entry.name === "APP_SERVER_TOKEN",
  );
  assert.ok(transportEntry && "valueFrom" in transportEntry);
  const transportRef = transportEntry.valueFrom.secretKeyRef;
  const transportSecret: V1Secret = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: transportRef.name, namespace, uid: randomUUID(), labels: revisionLabels },
    data: { [transportRef.key]: Buffer.from("transport-token").toString("base64") },
  };
  resources.set(`Secret/${transportRef.name}`, transportSecret);
  const provisioned = await driver.provisionStagedHarness({
    ...context,
    kubernetes: objects,
  });
  const expected = {
    targetRef: provisioned,
    configurationId: context.revision.configurationId,
  };
  const deploymentObj = resources.get(`Deployment/${name}`)!;
  const rsUid = randomUUID();
  resources.set(`ReplicaSet/${name}-rs`, {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    metadata: {
      name: `${name}-rs`,
      namespace,
      uid: rsUid,
      ownerReferences: [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          name,
          uid: deploymentObj.metadata!.uid!,
          controller: true,
        },
      ],
    },
  });
  const podObj: KubernetesObject & { status: Record<string, unknown> } = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: `${name}-pod`,
      namespace,
      uid: podUid,
      labels: {
        ...(deploymentObj.metadata?.labels ?? {}),
      },
      ownerReferences: [
        {
          apiVersion: "apps/v1",
          kind: "ReplicaSet",
          name: `${name}-rs`,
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
          ready: true,
          restartCount: 0,
          state: { terminated: { exitCode: 0, message: cert } },
        },
      ],
      containerStatuses: [
        {
          name: "agent",
          ready: true,
          restartCount: 0,
          state: { running: { startedAt: new Date() } },
        },
        {
          name: "box-workload",
          ready: true,
          restartCount: 0,
          state: { running: { startedAt: new Date() } },
        },
      ],
    },
  };
  pods.push(podObj);
  await driver.harnessStatus({
    ...context,
    kubernetes: objects,
    transportToken: "transport-token",
  });

  return {
    sourceId,
    staticDirectId,
    staticDirectBinding,
    oauth,
    directDeployment,
    driver,
    proxy,
    context,
    name,
    resources,
    pods,
    objects,
    expected,
    afterNextRefreshSnapshot(action: () => Promise<void>) {
      hooks.afterReadSnapshot = (id) => {
        if (id !== `Secret/${name}-refresh`) {
          return undefined;
        }
        hooks.afterReadSnapshot = undefined;
        return action();
      };
    },
    setReceipt(value: Record<string, unknown>) {
      receipt = value;
    },
  };
}

test(
  "two Boxes sharing an OAuth Source recover delivery independently",
  { timeout: 30_000 },
  async (t) => {
    const first = await stagedDirectBox(t, 1);
    const sourceRef = first.oauth[0]!.binding.sourceRef;
    const second = await stagedDirectBox(t, 1, sourceRef.id);
    assert.notEqual(first.name, second.name);
    assert.equal(second.context.revision.namespaceId, sourceRef.namespaceId);
    // Both workloads are provisioned by the Driver. Expose their resources to
    // the same Kubernetes client, as the API sees them after a restart.
    for (const [key, resource] of second.resources) {
      first.resources.set(key, resource);
    }
    first.pods.push(...second.pods);
    const firstId = first.context.revision.agentId;
    let authorized = true;
    const authorize = async (_source: unknown, agentId: string) =>
      agentId !== firstId || authorized;
    first.proxy.bindRenewalAuthorizer(authorize);
    const secret = (name: string) =>
      first.resources.get(`Secret/${name}-refresh`) as V1Secret | undefined;
    const delivered = (name: string) => {
      const encoded = secret(name)?.data?.["tokens.json"];
      return (
        encoded &&
        JSON.parse(Buffer.from(encoded, "base64").toString()).tokens[sourceRef.id].version
      );
    };
    let version = randomUUID();
    const expiry = new Date(Date.now() + 3600000).toISOString();
    const resolve = async () => ({ version, credential: "token-" + version, expiresAt: expiry });
    let proxy = first.proxy;
    const notify = () => proxy.notifyCredentialUpdated({ sourceRef, version }, resolve, t.signal);
    // Let the first Kubernetes POST hang. The second Box must receive the
    // version before the renewal deadline, and cancellation must free the scan.
    const directory = await temporaryDirectory(t, "box-renewal-");
    const stalled = Promise.withResolvers<void>();
    const deliveredToPeer = Promise.withResolvers<void>();
    const server = await recordingApiServer(t, directory, (request, response) => {
      if (request.method === "POST") {
        request.resume();
        stalled.resolve();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          groupVersion: "v1",
          resources: [{ name: "secrets", namespaced: true, kind: "Secret", verbs: ["create"] }],
        }),
      );
    });
    const { sdk, clientConfiguration } = await createKubernetesClientConfiguration(
      await writeKubeconfig(directory, server, "fixture-token"),
      (message) => new Error(message),
    );
    const client = createKubernetesObjectClient(sdk, clientConfiguration);
    const create = first.objects.create.bind(first.objects);
    const unavailable = t.mock.method(
      first.objects,
      "create",
      async (resource: KubernetesObject) => {
        if (resource.metadata?.name === first.name + "-refresh") {
          return client.create(resource);
        }
        const written = await create(resource);
        deliveredToPeer.resolve();
        return written;
      },
    );
    try {
      const deadline = new AbortController();
      const pending = assert.rejects(
        proxy.notifyCredentialUpdated({ sourceRef, version }, resolve, deadline.signal),
        (error: unknown) => (error as Error | undefined)?.name === "AbortError",
      );
      await Promise.all([stalled.promise, deliveredToPeer.promise]);
      deadline.abort();
      await pending;
    } finally {
      unavailable.mock.restore();
    }
    assert.equal(delivered(first.name), undefined);
    assert.equal(delivered(second.name), version);
    const healthyVersion = secret(second.name)!.metadata!.resourceVersion;
    // Reconstruct the delivery Driver with only the retained Kubernetes state.
    Object.assign(second.driver, { observer: Promise.resolve(first.objects) });
    proxy = second.proxy;
    proxy.bindRenewalAuthorizer(authorize);
    authorized = false;
    await assert.rejects(notify(), /Stop the Strands Box execution/);
    assert.equal(delivered(first.name), undefined);
    authorized = true;
    await notify();
    assert.equal(delivered(first.name), version);
    assert.equal(secret(second.name)!.metadata!.resourceVersion, healthyVersion);
    // A revoked binding can retain an old copy during withdrawal. No retry
    // may send it a new value or prevent updates to the authorized Box.
    const previous = version;
    authorized = false;
    version = randomUUID();
    await assert.rejects(notify(), /Stop the Strands Box execution/);
    assert.equal(delivered(first.name), previous);
    assert.equal(delivered(second.name), version);
    authorized = true;
    first.pods[0]!.metadata!.uid = randomUUID();
    await assert.rejects(notify(), /original Box Pod/);
    assert.equal(delivered(first.name), previous);
  },
);

test("staged Box direct static + rotating OAuth sources verify multi-static materialProof, hot-reload -refresh with CAS, and require Stop for withdrawal", async (t) => {
  const {
    sourceId,
    staticDirectId,
    staticDirectBinding,
    oauth,
    directDeployment,
    driver,
    proxy,
    context,
    name,
    resources,
    pods,
    objects,
    expected,
    setReceipt,
  } = await stagedDirectBox(t, 1);
  const oauthDirectBinding = oauth[0]!.binding;
  const oauthDirectId = oauthDirectBinding.sourceRef.id;
  const modelVer = randomUUID();
  const staticDirectVer = randomUUID();
  const oauthDirectVer = randomUUID();
  const modelSecret = "sk-model-direct-test-1234";
  const stripeSecret = "sk-stripe-direct-test-5678";
  const currentCredentials: Record<
    string,
    { version: string; credential: string; expiresAt?: string }
  > = {
    [sourceId]: { credential: modelSecret, version: modelVer },
    [staticDirectId]: { credential: stripeSecret, version: staticDirectVer },
    [oauthDirectId]: {
      credential: "lin-oauth-direct-test-9012",
      version: oauthDirectVer,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  };
  proxy.bindProjectionVerifier(async (source, projected) => {
    const current = currentCredentials[source.sourceRef.id]!;
    const checkSelection = () => undefined;
    if (current.version !== projected.version) {
      return { version: "changed", checkSelection };
    }
    if (current.credential !== projected.credential) {
      return { conflict: "The projected credential does not match its Source." };
    }
    return {
      version: "current",
      ...(current.expiresAt !== undefined ? { expiresAt: current.expiresAt } : {}),
      checkSelection,
    };
  });

  const bindings = directDeployment.bindings.map(({ bindingRef, sourceRef }) => ({
    bindingRef,
    resolveCredential: async () => currentCredentials[sourceRef.id]!,
  }));
  const { credentialProjections } = await proxy.configureDeployment(context, {
    ...expected,
    // Binding identity, not caller ordering, selects each resolver.
    bindings: bindings.toReversed(),
  });
  // A retry must not adopt an existing seed when a direct Source has been withdrawn.
  await assert.rejects(
    proxy.configureDeployment(context, {
      ...expected,
      bindings: bindings.filter(({ bindingRef }) => bindingRef !== oauthDirectBinding.bindingRef),
    }),
    /does not match the admitted execution/u,
  );

  const data = (resources.get(`ConfigMap/${name}`) as V1ConfigMap).data!;
  const materialSecret = resources.get(`Secret/${name}-material`) as V1Secret;
  const materialPayload = JSON.parse(
    Buffer.from(materialSecret.data!["material.json"]!, "base64").toString("utf8"),
  );
  const challenge = "d".repeat(64);
  const baseReport = {
    challenge,
    released: false,
    versions: {
      [sourceId]: modelVer,
      [staticDirectId]: staticDirectVer,
      [oauthDirectId]: oauthDirectVer,
    },
    policyHash: sha256Hex(data["policy.dw"]!),
    configHash: sha256Hex(data["box.toml"]!),
  };

  // Single-model proof (omitting static direct key) or tampered direct static key must fail closed!
  setReceipt({
    ...baseReport,
    materialProof: createHmac("sha256", Buffer.from(materialPayload.proofKey, "hex"))
      .update(challenge)
      .update(modelSecret)
      .digest("hex"),
  });
  await assert.rejects(proxy.getDeploymentStatus(context, expected), /does not match/i);

  setReceipt({
    ...baseReport,
    materialProof: createHmac("sha256", Buffer.from(materialPayload.proofKey, "hex"))
      .update(challenge)
      .update("\0")
      .update(sourceId)
      .update("\0")
      .update(modelSecret)
      .update("\0")
      .update(staticDirectId)
      .update("\0")
      .update("sk-tampered-direct-value")
      .digest("hex"),
  });
  await assert.rejects(proxy.getDeploymentStatus(context, expected), /does not match/i);

  // Exact multi-static HMAC proof succeeds and releases the launcher!
  const validProof = createHmac("sha256", Buffer.from(materialPayload.proofKey, "hex"))
    .update(challenge)
    .update("\0")
    .update(sourceId)
    .update("\0")
    .update(modelSecret)
    .update("\0")
    .update(staticDirectId)
    .update("\0")
    .update(stripeSecret)
    .digest("hex");
  setReceipt({ ...baseReport, materialProof: validProof });
  const driverContext = { ...context, kubernetes: objects };
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  await driver.prepareStagedHarness(driverContext, credentialProjections);
  await driver.activateStagedHarness(driverContext);
  setReceipt({ ...baseReport, materialProof: validProof, released: true });
  await driver.activateStagedHarness(driverContext);

  // Rotating direct OAuth Source hot-reloads via -refresh Secret when renewalAuthorizer allows.
  let renewalAllowed = true;
  proxy.bindRenewalAuthorizer(async (sourceRef) => {
    assert.equal(sourceRef.id, oauthDirectId);
    return renewalAllowed;
  });
  const notify = { sourceRef: oauthDirectBinding.sourceRef };
  // A later renewal finishes while the earlier resolver still holds the previous version.
  // Exercise the race both when creating the refresh Secret and when patching it.
  for (const stage of ["create", "patch"]) {
    const older = {
      credential: "lin-oauth-direct-older-1234",
      version: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const newer = {
      credential: "lin-oauth-direct-newer-5678",
      version: randomUUID(),
      expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
    };
    currentCredentials[oauthDirectId] = older;
    const current = async () => {
      if (currentCredentials[oauthDirectId]!.version === older.version) {
        currentCredentials[oauthDirectId] = newer;
        await proxy.notifyCredentialUpdated(notify, current, context.signal);
        return older;
      }
      return newer;
    };
    await proxy.notifyCredentialUpdated(notify, current, context.signal);
    const refreshSecret = resources.get(`Secret/${name}-refresh`) as V1Secret;
    const refreshTokens = JSON.parse(
      Buffer.from(refreshSecret.data!["tokens.json"]!, "base64").toString("utf8"),
    );
    assert.deepEqual(
      refreshTokens.tokens[oauthDirectId],
      { version: newer.version, value: newer.credential, expiresAt: newer.expiresAt },
      `A late ${stage} must not replace the newer delivery`,
    );
    assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "ready");
  }

  // Custody renews before its push reaches the Pod, or the push is refused. The Pod's
  // unexpired token keeps the revision pending; once that token expires it fails.
  currentCredentials[oauthDirectId] = {
    credential: "lin-oauth-direct-unpushed-1234",
    version: randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  assert.equal((await proxy.getDeploymentStatus(context, expected)).state, "pending");
  const expired = {
    credential: "lin-oauth-direct-expired-1234",
    version: randomUUID(),
    expiresAt: new Date(Date.now() - 1_000).toISOString(),
  };
  await proxy.notifyCredentialUpdated(notify, async () => expired, context.signal);
  assert.deepEqual(await proxy.getDeploymentStatus(context, expected), {
    state: "failed",
    code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
  });

  // Direct OAuth renewal fails closed BEFORE resolve() when renewalAuthorizer denies.
  renewalAllowed = false;
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: oauthDirectBinding.sourceRef },
      async () => assert.fail("Denied direct OAuth renewal must never resolve"),
      context.signal,
    ),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );

  // Direct static Source update and per-binding withdrawal both require runtime retirement (Stop).
  await assert.rejects(
    proxy.notifyCredentialUpdated(
      { sourceRef: staticDirectBinding.sourceRef },
      async () => assert.fail("Direct static Box update must never resolve"),
      context.signal,
    ),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );
  await assert.rejects(
    proxy.removeDeployment(context, {
      targetRef: expected.targetRef,
      bindingRefs: [staticDirectBinding.bindingRef],
    }),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );
  await assert.rejects(
    proxy.removeDeployment(context, {
      targetRef: expected.targetRef,
      bindingRefs: [oauthDirectBinding.bindingRef],
    }),
    { code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT" },
  );

  // Stop cleanup retires the Pod and removes -material, -refresh, and -release cleanly.
  pods.pop();
  await driver.cleanup(driverContext);
  await proxy.removeDeployment(context, { targetRef: expected.targetRef });
  assert.equal(resources.has(`Secret/${name}-material`), false);
  assert.equal(resources.has(`Secret/${name}-refresh`), false);
  assert.equal(resources.has(`ConfigMap/${name}-release`), false);
});

test("staged Box verifies a direct OAuth Source against its grant store through renewal and expiry", async (t) => {
  const grantedScopes = ["read"];
  const deliver = async (seedExpiresAt?: string, oauthCount = 1) => {
    const box = await stagedDirectBox(t, oauthCount);
    const oauthRefs = box.oauth.map(({ binding }) => binding.sourceRef);
    const oauthRef = oauthRefs[0]!;
    const store = new AccessTokenGrantStore(createTestSecretDriver());
    const custodyBySource = new Map<
      string,
      Awaited<ReturnType<AccessTokenGrantStore["create"]>>["custody"]
    >();
    for (const ref of oauthRefs) {
      const { custody } = await store.create(
        {
          sourceType: "oauth2-refresh-token",
          sourceId: ref.id,
          secret: {
            installationId: "ins_test",
            id: JSON.stringify(["token_service", "instance", "credential_source", ref.id]),
          },
        },
        {
          accessToken: "lin-oauth-seed-" + randomUUID(),
          refreshToken: randomUUID(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          grantedScopes,
        },
        t.signal,
      );
      custodyBySource.set(ref.id, custody);
    }
    const token = async (sourceId = oauthRef.id) => {
      const custody = custodyBySource.get(sourceId);
      assert.ok(custody);
      const current = (await store.observe(custody, t.signal, 0)).token;
      assert.ok(current);
      return {
        credential: current.accessToken,
        version: current.version,
        expiresAt: current.expiresAt,
      };
    };
    const statics: Record<string, { version: string; credential: string }> = {
      [box.sourceId]: { version: randomUUID(), credential: "sk-model-direct-test-1234" },
      [box.staticDirectId]: { version: randomUUID(), credential: "sk-stripe-direct-test-5678" },
    };
    const verify: Parameters<typeof box.proxy.bindProjectionVerifier>[0] = async (
      source,
      projected,
      signal,
    ) => {
      const checkSelection = () => undefined;
      const custody = custodyBySource.get(source.sourceRef.id);
      if (custody) {
        const check = await store.verifyProjection(custody, projected, (a, b) => a === b, signal);
        return "version" in check ? { ...check, checkSelection } : check;
      }
      const value = statics[source.sourceRef.id]!;
      assert.equal(projected.credential, value.credential);
      return { version: "current", checkSelection };
    };
    box.proxy.bindProjectionVerifier(verify);
    box.proxy.bindRenewalAuthorizer(async () => true);
    const seeds = new Map(
      await Promise.all(oauthRefs.map(async (ref) => [ref.id, await token(ref.id)] as const)),
    );
    const configure = (expiresAt?: string) =>
      box.proxy.configureDeployment(box.context, {
        ...box.expected,
        bindings: box.directDeployment.bindings.map((binding) => ({
          bindingRef: binding.bindingRef,
          resolveCredential: async () => {
            const seed = seeds.get(binding.sourceRef.id);
            return seed
              ? { ...seed, expiresAt: expiresAt ?? seed.expiresAt }
              : statics[binding.sourceRef.id]!;
          },
        })),
      });
    const materialKey = `Secret/${box.name}-material`;
    if (seedExpiresAt !== undefined) {
      await assert.rejects(configure(seedExpiresAt), {
        name: "ResourceStateConflictError",
        message: "The projected Box credential expiry differs from its Source.",
      });
      assert.equal(box.resources.has(materialKey), false);
    }
    await configure();
    const data = (box.resources.get(`ConfigMap/${box.name}`) as V1ConfigMap).data!;
    const material = box.resources.get(materialKey) as V1Secret;
    const payload: { proofKey: string; deliveries: { sourceId: string; expiresAt?: string }[] } =
      JSON.parse(Buffer.from(material.data!["material.json"]!, "base64").toString("utf8"));
    const { proofKey, deliveries } = payload;
    if (seedExpiresAt !== undefined) {
      // Model an already-stored mismatched seed and a launcher that read those exact bytes.
      const delivery = deliveries.find((entry) => entry.sourceId === oauthRef.id);
      assert.ok(delivery);
      delivery.expiresAt = seedExpiresAt;
      material.data!["material.json"] = Buffer.from(JSON.stringify(payload)).toString("base64");
    }
    const challenge = "e".repeat(64);
    const proof = createHmac("sha256", Buffer.from(proofKey, "hex")).update(challenge);
    for (const sourceId of [box.sourceId, box.staticDirectId]) {
      proof.update("\0").update(sourceId).update("\0").update(statics[sourceId]!.credential);
    }
    const report = {
      challenge,
      versions: {
        [box.sourceId]: statics[box.sourceId]!.version,
        [box.staticDirectId]: statics[box.staticDirectId]!.version,
        ...Object.fromEntries(oauthRefs.map((ref) => [ref.id, seeds.get(ref.id)!.version])),
      },
      policyHash: sha256Hex(data["policy.dw"]!),
      configHash: sha256Hex(data["box.toml"]!),
      materialProof: proof.digest("hex"),
    };
    box.setReceipt({ ...report, released: false });
    const driverContext = { ...box.context, kubernetes: box.objects };
    const status = async () => box.proxy.getDeploymentStatus(box.context, box.expected);
    const renew = async (expiresAt: string, sourceId = oauthRef.id) => {
      const custody = custodyBySource.get(sourceId);
      assert.ok(custody);
      const { sourceType } = custody;
      assert.equal(sourceType, "oauth2-refresh-token");
      const renewed = await store.renew(
        {
          ...custody,
          sourceType,
          resolveClient: async () => ({
            refreshGrant: async ({ attempt }) => {
              await attempt.claim();
              attempt.sending();
              return {
                accessToken: "lin-oauth-renewed-" + randomUUID(),
                refreshToken: randomUUID(),
                expiresAt,
                grantedScopes,
              };
            },
          }),
        },
        t.signal,
        (await token(sourceId)).version,
      );
      assert.equal(renewed.state, "ready");
    };
    return { box, oauthRef, oauthRefs, token, status, renew, driverContext, report, verify };
  };

  // A seed whose expiry differs from custody is never released.
  const mismatch = await deliver(new Date(Date.now() + 7_200_000).toISOString());
  assert.equal((await mismatch.status()).state, "ready");
  await assert.rejects(mismatch.box.driver.activateStagedHarness(mismatch.driverContext), {
    name: "ResourceStateConflictError",
    message: "The projected Box credential expiry differs from its Source.",
  });

  // A seed that expires while the launcher is held is never released.
  const held = await deliver();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_601_000 });
  await assert.rejects(held.box.driver.activateStagedHarness(held.driverContext), {
    code: "CREDENTIAL_ACTIVATION_PENDING",
    message: "The held Box credential has expired.",
  });
  t.mock.timers.reset();

  // A later revision starts from the Source's existing token, so a scheduled renewal can
  // land while its launcher is held. Release uses the unexpired seed; the refresh Secret
  // then delivers the current token.
  const renewedWhileHeld = await deliver();
  await renewedWhileHeld.renew(new Date(Date.now() + 1_800_000).toISOString());
  assert.deepEqual(await renewedWhileHeld.status(), { state: "ready" });
  await renewedWhileHeld.box.driver.activateStagedHarness(renewedWhileHeld.driverContext);
  assert.ok(renewedWhileHeld.box.resources.has(`ConfigMap/${renewedWhileHeld.box.name}-release`));
  renewedWhileHeld.box.setReceipt({ ...renewedWhileHeld.report, released: true });
  assert.deepEqual(await renewedWhileHeld.status(), { state: "pending" });
  await renewedWhileHeld.box.proxy.notifyCredentialUpdated(
    { sourceRef: renewedWhileHeld.oauthRef },
    renewedWhileHeld.token,
    t.signal,
  );
  assert.deepEqual(await renewedWhileHeld.status(), { state: "ready" });
  const renewedToken = await renewedWhileHeld.token();
  const renewedRefresh = renewedWhileHeld.box.resources.get(
    `Secret/${renewedWhileHeld.box.name}-refresh`,
  ) as V1Secret;
  assert.deepEqual(
    JSON.parse(Buffer.from(renewedRefresh.data!["tokens.json"]!, "base64").toString("utf8")).tokens[
      renewedWhileHeld.oauthRef.id
    ],
    {
      version: renewedToken.version,
      value: renewedToken.credential,
      expiresAt: renewedToken.expiresAt,
    },
  );

  // A renewed Source whose held seed expires before release still fails permanently.
  const expiredWhileHeld = await deliver();
  await expiredWhileHeld.renew(new Date(Date.now() + 7_200_000).toISOString());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_601_000 });
  try {
    assert.deepEqual(await expiredWhileHeld.status(), {
      state: "failed",
      code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
    });
    await assert.rejects(
      expiredWhileHeld.box.driver.activateStagedHarness(expiredWhileHeld.driverContext),
      /The projected Box credential version changed/u,
    );
    assert.equal(
      expiredWhileHeld.box.resources.has(`ConfigMap/${expiredWhileHeld.box.name}-release`),
      false,
    );
  } finally {
    t.mock.timers.reset();
  }

  // Custody refuses a renewed Source it no longer serves (withdrawn, deleted, disabled or
  // disconnected) before the held seed's expiry is considered, so the seed is never released.
  const withdrawnWhileHeld = await deliver();
  await withdrawnWhileHeld.renew(new Date(Date.now() + 1_800_000).toISOString());
  withdrawnWhileHeld.box.proxy.bindProjectionVerifier(async (source, projected, signal) =>
    source.sourceRef.id === withdrawnWhileHeld.oauthRef.id
      ? { conflict: "The credential source is unavailable." }
      : withdrawnWhileHeld.verify(source, projected, signal),
  );
  await assert.rejects(withdrawnWhileHeld.status(), { name: "ResourceStateConflictError" });
  await assert.rejects(
    withdrawnWhileHeld.box.driver.activateStagedHarness(withdrawnWhileHeld.driverContext),
    { name: "ResourceStateConflictError" },
  );
  assert.equal(
    withdrawnWhileHeld.box.resources.has(`ConfigMap/${withdrawnWhileHeld.box.name}-release`),
    false,
  );

  // Custody renews before its push reaches the Pod: pending, then ready once pushed.
  const live = await deliver();
  await live.box.driver.activateStagedHarness(live.driverContext);
  live.box.setReceipt({ ...live.report, released: true });
  assert.equal((await live.status()).state, "ready");
  await live.renew(new Date(Date.now() + 1_800_000).toISOString());
  assert.equal((await live.status()).state, "pending");
  await live.box.proxy.notifyCredentialUpdated({ sourceRef: live.oauthRef }, live.token, t.signal);
  assert.equal((await live.status()).state, "ready");

  // An existing refresh Secret without tokens.json is malformed, unlike an absent
  // first refresh. The daemon cannot fall back to the seed after seeing a rotation.
  const refreshKey = `Secret/${live.box.name}-refresh`;
  const savedRefresh = live.box.resources.get(refreshKey)!;
  live.box.resources.set(refreshKey, { ...savedRefresh, data: {} } as V1Secret);
  assert.deepEqual(await live.status(), {
    state: "failed",
    code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
  });
  live.box.resources.set(refreshKey, savedRefresh);

  // A renewal that never reaches the Pod fails the revision once the Pod's token expires.
  await live.renew(new Date(Date.now() + 3_600_000).toISOString());
  assert.equal((await live.status()).state, "pending");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1_801_000 });
  assert.deepEqual(await live.status(), {
    state: "failed",
    code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
  });
  t.mock.timers.reset();

  // A second admitted Source can concurrently update the same refresh Secret via
  // notifyCredentialUpdated while the first Source's read is held. Its fresh entry
  // cannot extend the lifetime of the first Source's expired credential.
  const multi = await deliver(undefined, 2);
  const [firstRef, secondRef] = multi.oauthRefs as [
    (typeof multi.oauthRefs)[number],
    (typeof multi.oauthRefs)[number],
  ];
  assert.ok(firstRef.id.startsWith("cs_") && secondRef.id.startsWith("cs_"));
  await multi.box.driver.activateStagedHarness(multi.driverContext);
  multi.box.setReceipt({ ...multi.report, released: true });
  const multiNow = Date.now();
  await multi.renew(new Date(multiNow + 1_800_000).toISOString(), firstRef.id);
  await multi.box.proxy.notifyCredentialUpdated(
    { sourceRef: firstRef },
    () => multi.token(firstRef.id),
    t.signal,
  );
  assert.equal((await multi.status()).state, "ready");
  await multi.renew(new Date(multiNow + 7_200_000).toISOString(), firstRef.id);
  assert.equal((await multi.status()).state, "pending");
  await multi.renew(new Date(multiNow + 7_200_000).toISOString(), secondRef.id);
  let pushedSecond = false;
  multi.box.afterNextRefreshSnapshot(async () => {
    await multi.box.proxy.notifyCredentialUpdated(
      { sourceRef: secondRef },
      () => multi.token(secondRef.id),
      t.signal,
    );
    pushedSecond = true;
  });
  t.mock.timers.enable({ apis: ["Date"], now: multiNow + 1_801_000 });
  try {
    assert.deepEqual(await multi.status(), {
      state: "failed",
      code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
    });
    assert.equal(pushedSecond, true);
    const updatedRefresh = multi.box.resources.get(`Secret/${multi.box.name}-refresh`) as V1Secret;
    const updatedTokens = JSON.parse(
      Buffer.from(updatedRefresh.data!["tokens.json"]!, "base64").toString("utf8"),
    ).tokens as Record<string, { version: string }>;
    assert.equal(updatedTokens[secondRef.id]?.version, (await multi.token(secondRef.id)).version);
  } finally {
    t.mock.timers.reset();
  }

  await t.test("a current observation must come from one verifier", async (subtest) => {
    const run = await deliver();
    const { box, driverContext, report, oauthRef, token, verify } = run;
    await box.driver.activateStagedHarness(driverContext);
    box.setReceipt({ ...report, released: true });
    await run.renew(new Date(Date.now() + 1_800_000).toISOString());
    await box.proxy.notifyCredentialUpdated({ sourceRef: oauthRef }, token, subtest.signal);
    assert.deepEqual(await run.status(), { state: "ready" });
    const refreshed = await token();
    let originalAcceptedStatic = false;
    let replacementAcceptedRefresh = false;
    let replacementRejectedStatic = false;
    box.proxy.bindProjectionVerifier(async (source, projected, signal) => {
      const result = await verify(source, projected, signal);
      if (
        source.sourceRef.id === box.staticDirectId &&
        "version" in result &&
        result.version === "current"
      ) {
        originalAcceptedStatic = true;
      }
      return result;
    });
    box.afterNextRefreshSnapshot(async () => {
      assert.ok(originalAcceptedStatic);
      box.proxy.bindProjectionVerifier(async (source, projected, signal) => {
        if (source.sourceRef.id === box.staticDirectId) {
          replacementRejectedStatic = true;
          return { conflict: "replacement rejects the static Source" };
        }
        const result = await verify(source, projected, signal);
        if (
          source.sourceRef.id === oauthRef.id &&
          projected.version === refreshed.version &&
          "version" in result &&
          result.version === "current"
        ) {
          replacementAcceptedRefresh = true;
        }
        return result;
      });
    });
    const outcome = await run.status().then(
      (status) => ({ status, error: undefined }),
      (error: unknown) => ({ status: undefined, error }),
    );
    assert.ok(originalAcceptedStatic);
    assert.ok(replacementAcceptedRefresh);
    assert.equal(replacementRejectedStatic, false);
    // A fresh observation actually asks the replacement about the earlier static Source.
    await assert.rejects(run.status(), /replacement rejects the static Source/u);
    assert.ok(replacementRejectedStatic);
    box.proxy.bindProjectionVerifier(verify);
    assert.deepEqual(await run.status(), { state: "ready" });
    assert.equal(outcome.status, undefined);
    assert.ok(outcome.error instanceof Error);
    assert.match(outcome.error.message, /does not match the admitted execution/u);
  });

  // A stale owner must not turn an expired projection into permanent retirement.
  // Rebind during the confirming GET, after the last custody read.
  const rebound = await deliver();
  await rebound.box.driver.activateStagedHarness(rebound.driverContext);
  rebound.box.setReceipt({ ...rebound.report, released: true });
  const reboundNow = Date.now();
  await rebound.renew(new Date(reboundNow + 7_200_000).toISOString());
  let reboundDuringReread = false;
  rebound.box.afterNextRefreshSnapshot(async () => {
    rebound.box.afterNextRefreshSnapshot(async () => {
      reboundDuringReread = true;
      rebound.box.proxy.bindProjectionVerifier(async () =>
        assert.fail("the old observation must not start using the new verifier"),
      );
    });
  });
  t.mock.timers.enable({ apis: ["Date"], now: reboundNow + 3_601_000 });
  try {
    await assert.rejects(rebound.status(), /does not match the admitted execution/u);
    assert.equal(reboundDuringReread, true);
  } finally {
    t.mock.timers.reset();
  }

  // Hold the GET's old snapshot (including the first 404) across a timely push.
  // The next observation must verify the replacement before reporting ready.
  for (const firstPush of [true, false]) {
    const race = await deliver();
    await race.box.driver.activateStagedHarness(race.driverContext);
    race.box.setReceipt({ ...race.report, released: true });
    const now = Date.now();
    const push = () =>
      race.box.proxy.notifyCredentialUpdated({ sourceRef: race.oauthRef }, race.token, t.signal);
    if (!firstPush) {
      await race.renew(new Date(now + 1_800_000).toISOString());
      await push();
    }
    await race.renew(new Date(now + 7_200_000).toISOString());
    race.box.afterNextRefreshSnapshot(async () => {
      await push();
      t.mock.timers.enable({ apis: ["Date"], now: now + 3_601_000 });
    });
    try {
      assert.deepEqual(await race.status(), { state: "pending" });
      assert.deepEqual(await race.status(), { state: "ready" });
    } finally {
      t.mock.timers.reset();
    }
  }
});

test("staged Box refuses oversized escaped material before creating the immutable Secret", async (t) => {
  const { proxy, context, expected, directDeployment, resources, name, oauth } =
    await stagedDirectBox(t, 8);
  const rotating = new Set(oauth.map(({ binding }) => binding.sourceRef.id));
  const expiresAt = "2030-12-01T00:00:00Z";
  proxy.bindProjectionVerifier(async ({ sourceRef }) => ({
    version: "current",
    ...(rotating.has(sourceRef.id) ? { expiresAt } : {}),
    checkSelection: () => undefined,
  }));
  // Eight individually valid 4096-byte values exceed 64 KiB only after JSON escaping and framing.
  const configure = (credential: string) =>
    proxy.configureDeployment(context, {
      ...expected,
      bindings: directDeployment.bindings.map((binding) => ({
        bindingRef: binding.bindingRef,
        resolveCredential: async () =>
          rotating.has(binding.sourceRef.id)
            ? { credential, version: "v1", expiresAt }
            : { credential: "x".repeat(16), version: "v1" },
      })),
    });
  await assert.rejects(configure("\\".repeat(4096)), {
    name: "ResourceStateConflictError",
    message: "Strands Box material.json exceeds 65536 bytes.",
  });
  assert.equal(resources.has(`Secret/${name}-material`), false);
  await configure("x".repeat(4096));
  assert.ok(resources.has(`Secret/${name}-material`));
});

test("staged Box accepts a 64 KiB refresh and keeps it when renewal grows by one byte", async (t) => {
  const { proxy, context, oauth, resources, name } = await stagedDirectBox(t, 8);
  proxy.bindRenewalAuthorizer(async () => true);
  const refresh = (index: number, credential: string) =>
    proxy.notifyCredentialUpdated(
      { sourceRef: oauth[index]!.binding.sourceRef },
      async () => ({ credential, version: randomUUID(), expiresAt: "2030-12-01T00:00:00Z" }),
      context.signal,
    );
  for (let i = 0; i < 7; i++) {
    await refresh(i, "\\".repeat(4096));
  }
  await refresh(7, "x".repeat(4096));
  const secret = () => resources.get(`Secret/${name}-refresh`) as V1Secret;
  const bytes = () => Buffer.from(secret().data!["tokens.json"]!, "base64").length;
  // Replacing one ordinary byte with a backslash adds one JSON escape byte.
  const padding = 65536 - bytes();
  const value = (escapes: number) => "\\".repeat(escapes) + "x".repeat(4096 - escapes);
  await refresh(7, value(padding));
  assert.equal(bytes(), 65536);
  const retained = structuredClone(secret());
  await assert.rejects(refresh(7, value(padding + 1)), {
    name: "ResourceStateConflictError",
    message: "Strands Box tokens.json exceeds 65536 bytes.",
  });
  assert.deepEqual(secret(), retained);
});

async function createBoxRenewalAuthorizerFixture(
  t: TestContext,
  replacementDefaults?: readonly SandboxNetworkPolicyRule[],
  excludedCidrs: readonly string[] = managedBoxSelection.excludedCidrs,
) {
  const installationId = "ins_" + randomUUID();
  const installation = {
    id: installationId,
    name: "Box co-located withdrawal test",
    createdAt: new Date().toISOString(),
  };
  const store = new InMemoryPlatformState();
  await store.transact((unit) => unit.installations.createInstallation(installation));
  const secretDriver = createTestSecretDriver();
  const base = createInstallationDriverConfiguration();
  async function loadCompute(ranges: readonly string[]) {
    const settings = structuredClone(base);
    Object.assign(settings.drivers.compute.configuration.network, { excludedCidrs: ranges });
    const drivers = await loadInstallationFile(t, {
      ...settings,
      drivers: { ...settings.drivers, token_service: { id: "occ", configuration: {} } },
    });
    assert.ok(drivers);
    return drivers;
  }
  const originalCompute = (await loadCompute(managedBoxSelection.excludedCidrs)).computeDriver;
  const runtime = { ...(await loadCompute(excludedCidrs)), secretDriver };
  const bootstrap = new OpenClawController(installation, { state: store });
  await installTokenServiceDriver(bootstrap, runtime, store);
  const owner = bootstrap.selectedDriver("token_service");
  const instanceId = bootstrap.currentTokenServiceInstanceId();

  const {
    staged,
    stagedOptions,
    sandbox: driver,
    sourceId: modelSourceId,
    deployment: baseDeployment,
  } = await stagedStockFixture({
    instanceId,
    registerSource: async (ns) => {
      await store.transact((unit) => unit.namespaces.createNamespace(ns));
      const source = await owner.createSource(
        {
          type: "static",
          namespaceId: ns.id,
          name: "Box model",
          secret: randomUUID(),
          config: { provider_preset: "openai" },
          lifecycleConfig: { settings: {} },
        },
        t.signal,
      );
      return source.id;
    },
  });

  const namespaceId = staged.namespace.id;
  const agentId = staged.revision.agentId;
  const revisionId = staged.revision.id;
  const oauthSourceId = "cs_" + randomUUID();
  const googleSourceId = "cs_" + randomUUID();
  const googleTemplateId = "ctp_" + randomUUID();
  const googleHost = "cloudresourcemanager.googleapis.com";
  const googlePath = "/v3/projects/research";
  const githubSourceId = "cs_" + randomUUID();
  const githubClientId = "ccr_" + randomUUID();
  const templateId = "ctp_" + randomUUID();
  const now = new Date().toISOString();

  const oauthClientId = "ccr_" + randomUUID();
  await store.transact(async (unit) => {
    await unit.credentialClients.create({
      id: oauthClientId,
      namespaceId,
      kind: "oauth2",
      displayName: "Linear OAuth Client",
      issuer: "https://auth.linear.example",
      allowedTokenUrls: ["https://auth.linear.example/token"],
      clientId: "linear-client",
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    await unit.credentialClients.create({
      id: githubClientId,
      namespaceId,
      kind: "github-app",
      displayName: "GitHub App Client",
      appId: "12345",
      allowedTokenUrls: ["https://api.github.com/app/installations/67890/access_tokens"],
      tokenServiceInstanceId: instanceId,
      createdAt: now,
    });
    await unit.connectionTemplates.createConnectionTemplate({
      id: templateId,
      namespaceId,
      displayName: "Box Linear Manual OAuth",
      createdAt: now,
      current: {
        templateId,
        version: 1,
        mode: "oauth",
        oauthMetadata: {
          grantType: "authorization_code",
          setup: "manual",
          issuer: "https://auth.linear.example",
          authorizationUrl: "https://auth.linear.example/authorize",
          tokenUrl: "https://auth.linear.example/token",
          scopes: ["read"],
          authorizationParameters: {},
          configured: true,
          useSharedCallback: false,
        },
        destinations: [{ host: "api.linear.app", port: 443, path: "/graphql", methods: ["POST"] }],
        createdAt: now,
      },
    });
    await unit.credentialSources.createCredentialSource({
      id: oauthSourceId,
      namespaceId,
      name: "Direct OAuth",
      type: "oauth2-refresh-token",
      tokenServiceInstanceId: instanceId,
      connectionTemplateId: templateId,
      credentialClientId: oauthClientId,
      consent: {
        kind: "connection_template",
        version: 1,
        ownerPrincipalId: "operator",
        requestedScopes: ["read"],
        grantedScopes: ["read"],
      },
      state: "ready",
      createdAt: now,
      backendRef: { provider: "occ" },
    });
    await unit.connectionTemplates.createConnectionTemplate({
      id: googleTemplateId,
      namespaceId,
      displayName: "Project metadata",
      createdAt: now,
      current: {
        templateId: googleTemplateId,
        version: 1,
        mode: "gcp-workload-identity",
        destinations: [{ host: googleHost, port: 443, path: googlePath, methods: ["GET"] }],
        createdAt: now,
      },
    });
    await unit.credentialSources.createCredentialSource({
      id: googleSourceId,
      namespaceId,
      name: "Project reader",
      type: "gcp-workload-identity",
      tokenServiceInstanceId: instanceId,
      connectionTemplateId: googleTemplateId,
      serviceAccountEmail: "reader@research.iam.gserviceaccount.com",
      state: "ready",
      createdAt: now,
    });
    await unit.credentialSources.createCredentialSource({
      id: githubSourceId,
      namespaceId,
      name: "GitHub App",
      type: "github-app-installation",
      tokenServiceInstanceId: instanceId,
      credentialClientId: githubClientId,
      scope: {
        appId: "12345",
        installationId: "67890",
        repositories: [{ repositoryId: "111", repository: "acme/app" }],
        permissions: { metadata: "read", contents: "read" },
      },
      state: "ready",
      createdAt: now,
      backendRef: { provider: "occ" },
    });
  });

  function registerBox(
    networkPolicies: readonly SandboxNetworkPolicyRule[],
    ranges: readonly string[],
  ) {
    const configuration = {
      ...stagedOptions,
      kubernetes: {
        ...stagedOptions.kubernetes,
        stockLauncher: { namespace: kubernetesNamespaceName(namespaceId) },
      },
      policy: { ...stagedOptions.policy, networkPolicies },
    };
    const sandbox = new StrandsBoxSandboxDriver(configuration, {
      ...managedBoxSelection,
      excludedCidrs: ranges,
      id: driver.id,
      sandboxNetworkPolicyDefaults: [],
    });
    const proxy = new StrandsBoxCredentialProxyDriver(sandbox);
    const registration = new InstalledDriver(
      {
        id: sandbox.id,
        implementation: sandbox.implementation,
        configuration: { ...configuration, excludedCidrs: [...ranges].sort() },
      },
      { capabilities: { sandbox, credential_proxy: proxy } },
    );
    return { sandbox, proxy, registration };
  }
  const original = registerBox([], managedBoxSelection.excludedCidrs);
  const { sandbox: grantDriver, proxy: grantProxy, registration } = original;

  const authorization = { header: "authorization" as const };
  const configurationId = "cfg_" + randomUUID();
  const repoGrants = [{ repository: "acme/app", access: "read" as const }];
  const repoRequests = githubRepositoryGitRequests(repoGrants);
  const oauthRequest = {
    binary: "/**",
    host: "api.linear.app",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/graphql" },
  };
  const googleRequest = {
    binary: "/**",
    host: googleHost,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: googlePath },
  };
  const googleRef = { kind: "credential_source" as const, namespaceId, id: googleSourceId };
  const combinedRevision = {
    ...staged.revision,
    configurationId,
    sandboxPolicy: {
      ...staged.revision.sandboxPolicy!,
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(repoGrants, repoGrants)!,
    },
    repositoryCredentials: {
      authorization: "credential_source" as const,
      driver: { id: "github", implementation: "github/app" },
      bindings: [
        {
          repositoryRef: "acme-app",
          profile: "github-repository",
          backendId: "backend_github",
          grant: { providerInstanceId: "github-app", repositoryId: "111", grantId: "grant-1" },
        },
      ],
    },
    credentialDeployment: {
      ...baseDeployment,
      driver: registration.ref,
      networkAccessPolicy: {
        allowed: [
          ...baseDeployment.networkAccessPolicy.allowed,
          ...repoRequests,
          oauthRequest,
          googleRequest,
        ],
      },
      bindings: [
        ...baseDeployment.bindings,
        {
          bindingRef: "repository",
          sourceRef: { kind: "credential_source" as const, namespaceId, id: githubSourceId },
          consumer: { kind: "repository" as const },
          projection: { environment: "GITHUB_TOKEN" },
          injectionPolicy: {
            allowedRequests: repoRequests.map((request) => ({
              ...request,
              presentation: authorization,
            })),
          },
        },
        {
          bindingRef: `credential_source:${oauthSourceId}`,
          sourceRef: { kind: "credential_source" as const, namespaceId, id: oauthSourceId },
          consumer: { kind: "credential_source" as const },
          projection: { environment: "PARTNER_API_TOKEN" },
          injectionPolicy: { allowedRequests: [{ ...oauthRequest, presentation: authorization }] },
        },
        {
          bindingRef: `credential_source:${googleSourceId}`,
          sourceRef: googleRef,
          consumer: { kind: "credential_source" as const },
          projection: { environment: "PROJECT_TOKEN" },
          injectionPolicy: { allowedRequests: [{ ...googleRequest, presentation: authorization }] },
        },
      ],
    },
    credentialSources: [
      {
        sourceId: modelSourceId,
        sourceType: "static" as const,
        tokenServiceInstanceId: instanceId,
      },
      {
        sourceId: githubSourceId,
        sourceType: "github-app-installation" as const,
        tokenServiceInstanceId: instanceId,
      },
      {
        sourceId: oauthSourceId,
        sourceType: "oauth2-refresh-token" as const,
        tokenServiceInstanceId: instanceId,
        connectionTemplate: { id: templateId, version: 1 },
      },
      {
        sourceId: googleSourceId,
        sourceType: "gcp-workload-identity" as const,
        tokenServiceInstanceId: instanceId,
        connectionTemplate: { id: googleTemplateId, version: 1 },
      },
    ],
  };

  // Freeze the original Kubernetes exclusions before loading the replacement owner.
  Object.assign(combinedRevision.compute, {
    id: originalCompute.id,
    admission: originalCompute.admitRevision!(combinedRevision),
  });

  // Validate the deployment and revision through Strands Box's production admission path
  // before exercising renewal authorization and withdrawal checks.
  const modelSource = await store.read((view) =>
    view.credentialSources.findCredentialSource(namespaceId, modelSourceId),
  );
  assert.ok(modelSource);
  assert.deepEqual(
    strandsBoxAgentModelGrant({
      agent: combinedRevision,
      sandbox: grantDriver,
      source: modelSource,
      harness: combinedRevision.harness,
    }),
    STOCK_RESPONSES_MATCH,
  );
  const admissionReasons: string[] = [];
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: grantDriver,
      proxy: grantProxy,
      policy: combinedRevision.credentialDeployment,
      explain: (reason) => admissionReasons.push(reason),
    }),
    true,
    admissionReasons.join("; "),
  );
  const admissionContext = {
    namespace: staged.namespace,
    revision: combinedRevision,
    signal: t.signal,
  };
  grantDriver.requireStaged(admissionContext);
  await grantProxy.deployProxy(admissionContext);

  await store.transact(async (unit) => {
    await unit.configurations.createConfiguration({
      id: combinedRevision.configurationId,
      namespaceId,
      kind: "agent",
      generation: 1,
      createdAt: now,
    });
    await unit.agents.createAgent({
      id: agentId,
      namespaceId,
      name: "colocated-box-agent",
      configurationId: combinedRevision.configurationId,
      backendId: null,
      harnessAuth: { method: "credential_source", sourceId: modelSourceId },
      credentialSources: [
        { sourceId: modelSourceId },
        { sourceId: githubSourceId },
        { sourceId: oauthSourceId, environment: "PARTNER_API_TOKEN" },
        { sourceId: googleSourceId, environment: "PROJECT_TOKEN" },
      ],
      executionMode: "dedicated",
      gatewayManagedMode: true,
      servicePrincipalId: combinedRevision.servicePrincipalId,
      status: "active",
      desiredRuntimeState: "running",
      activeRevisionId: revisionId,
      createdAt: now,
      repositoryAccess: {
        defaultProfile: "github-repository",
        githubAppClientId: githubClientId,
        repositories: [{ repositoryRef: "acme-app", access: "read" }],
      },
    });
    await unit.revisions.createRevision(combinedRevision);
    await unit.agents.transitionAgentDesiredRuntimeState(
      namespaceId,
      agentId,
      "stopped",
      "running",
    );
    await unit.operations.append({
      kind: "agent_revision",
      action: "reconcile",
      namespaceId,
      resourceId: revisionId,
      actorId: "original-deployer",
    });
  });

  const {
    sandbox: currentDriver,
    proxy: currentProxy,
    registration: currentRegistration,
  } = replacementDefaults ? registerBox(replacementDefaults, excludedCidrs) : original;
  const renewalBinding = t.mock.method(currentProxy, "bindRenewalAuthorizer");
  const controller = new OpenClawController(installation, {
    state: store,
    driverConfigurations: [
      {
        capability: "sandbox",
        driverId: currentDriver.id,
        implementation: "strands-box",
        definition: {
          configurationSchema: StrandsBoxSandboxDriver.configurationSchema,
          validateConfiguration: StrandsBoxSandboxDriver.validateConfiguration,
          configurationContributions: [SandboxNetworkPolicyConfiguration],
        },
      },
    ],
  });
  const deniedSourceIds = new Set<string>();
  const checkedResourceIds: string[] = [];
  controller.installDriver(
    new InstalledDriver(
      { id: "allow-iam", implementation: "test/iam", configuration: {} },
      {
        capabilities: {
          iam: {
            capability: "iam",
            id: "allow-iam",
            implementation: "test/iam",
            async lookupIdentity() {
              return undefined;
            },
            async authorize(request) {
              if (
                request.action === "operate" &&
                request.resource.kind === "credential_source" &&
                request.resource.id !== undefined
              ) {
                checkedResourceIds.push(request.resource.id);
              }
              const denied =
                request.action === "operate" &&
                request.resource.kind === "credential_source" &&
                request.resource.id !== undefined &&
                deniedSourceIds.has(request.resource.id);
              return {
                driverId: "allow-iam",
                allowed: !denied,
                reason: denied ? "revoked" : "test",
                evidence: { groupIds: [], bindingIds: [], roleIds: [], restrictionIds: [] },
              };
            },
          },
        },
      },
    ),
    ["iam"],
  );
  controller.registerDriver(runtime.computeDriver);
  controller.selectDriver("compute", runtime.computeDriver.id);
  controller.installDriver(currentRegistration, ["sandbox", "credential_proxy"]);
  await installTokenServiceDriver(
    controller,
    {
      ...runtime,
      nativeCredentialDelivery: {
        kind: "strands-box",
        sandbox: currentDriver,
        proxy: currentProxy,
      },
      sandboxDriver: currentDriver,
      sandboxRegistration: currentRegistration,
      credentialDeliveryRegistration: currentRegistration,
    },
    store,
  );
  const [authorize] = renewalBinding.mock.calls[0]!.arguments;
  renewalBinding.mock.restore();

  return {
    authorize,
    store,
    installation,
    runtime,
    currentRegistration,
    grantDriver,
    grantProxy,
    registration,
    instanceId,
    combinedRevision,
    modelSource,
    namespaceId,
    agentId,
    revisionId,
    modelSourceId,
    githubSourceId,
    googleRef,
    deniedSourceIds,
    checkedResourceIds,
    oauthRef: { kind: "credential_source" as const, namespaceId, id: oauthSourceId },
  };
}

test("Strands Box renewal authorizer denies direct OAuth renewal when a pending finite repository withdrawal exists on the same Pod", async (t) => {
  const { authorize, store, namespaceId, agentId, revisionId, oauthRef } =
    await createBoxRenewalAuthorizerFixture(t);

  assert.equal(
    await authorize(oauthRef, agentId, revisionId, t.signal),
    true,
    "direct OAuth renewal is allowed while no repository withdrawal is pending",
  );

  await store.transact((unit) =>
    unit.repositorySessions.withdrawFinite(
      { namespaceId, agentId, revisionId },
      new Date(Date.now() + 1000).toISOString(),
    ),
  );
  assert.equal(
    await authorize(oauthRef, agentId, revisionId, t.signal),
    false,
    "pending finite repository withdrawal on the same Pod must deny direct OAuth renewal",
  );
});

test("Strands Box renewal authorizer checks credential_source:operate on the pushed Source while keeping revision-wide withdrawal refusal", async (t) => {
  const {
    authorize,
    store,
    namespaceId,
    agentId,
    revisionId,
    modelSourceId,
    githubSourceId,
    combinedRevision,
    grantDriver,
    googleRef,
    deniedSourceIds,
    checkedResourceIds,
    oauthRef,
  } = await createBoxRenewalAuthorizerFixture(t);

  const { sources } = validateStockRevision(combinedRevision, grantDriver.stockPolicyCapabilities);
  // Both access tokens rotate independently. Only the pushed Source needs a current grant.
  deniedSourceIds.add(modelSourceId);
  deniedSourceIds.add(githubSourceId);
  for (const ref of [oauthRef, googleRef]) {
    assert.equal(sources?.find((source) => source.sourceId === ref.id)?.rotating, true);
    checkedResourceIds.length = 0;
    assert.equal(await authorize(ref, agentId, revisionId, t.signal), true);
    assert.deepEqual(checkedResourceIds, [ref.id]);
    deniedSourceIds.add(ref.id);
    assert.equal(await authorize(ref, agentId, revisionId, t.signal), false);
  }
  deniedSourceIds.clear();

  // An unbound Source is refused before IAM authorization.
  checkedResourceIds.length = 0;
  assert.equal(
    await authorize(
      { kind: "credential_source", namespaceId, id: "cs_" + randomUUID() },
      agentId,
      revisionId,
      t.signal,
    ),
    false,
    "unbound Source must be refused",
  );
  assert.deepEqual(checkedResourceIds, []);

  // Withdrawal on any Source blocks renewal for the whole revision.
  await store.transact((unit) =>
    unit.credentialSources.requestCredentialWithdrawal({
      namespaceId,
      agentId,
      revisionId,
      credentialSourceId: modelSourceId,
      state: "pending",
      requestedBy: "operator",
      requestedAt: new Date().toISOString(),
    }),
  );
  for (const ref of [oauthRef, googleRef]) {
    assert.equal(await authorize(ref, agentId, revisionId, t.signal), false);
  }
});

test("strandsBoxAgentModelGrant refuses draft plugins or networkProxy and maps revision failures to ResourceStateConflictError", async (t) => {
  const { store, grantDriver, combinedRevision, modelSource, namespaceId, agentId } =
    await createBoxRenewalAuthorizerFixture(t);
  const draftAgent = await store.read((view) => view.agents.findAgent(namespaceId, agentId));
  assert.ok(draftAgent);
  const check = (agent: Parameters<typeof strandsBoxAgentModelGrant>[0]["agent"]) =>
    strandsBoxAgentModelGrant({
      agent,
      sandbox: grantDriver,
      source: modelSource,
      harness: combinedRevision.harness,
    });

  assert.deepEqual(check(draftAgent), STOCK_RESPONSES_MATCH);
  assert.throws(
    () => check({ ...draftAgent, plugins: { diffs: { enabled: true } } }),
    ResourceStateConflictError,
  );
  assert.throws(
    () => check({ ...draftAgent, networkProxy: { url: "http://proxy.internal:3128" } }),
    ResourceStateConflictError,
  );
  assert.throws(
    () => check({ ...combinedRevision, networkProxy: { url: "http://proxy.internal:3128" } }),
    ResourceStateConflictError,
  );
});

test("Strands Box notifyCredentialUpdated bounds non-cooperative renewalAuthorizer and fences late Secret writes", async (t) => {
  const boxA = await stagedDirectBox(t, 1);
  const sourceRef = boxA.oauth[0]!.binding.sourceRef;
  const boxB = await stagedDirectBox(t, 1, sourceRef.id);
  for (const [key, resource] of boxB.resources) {
    boxA.resources.set(key, resource);
  }
  boxA.pods.push(...boxB.pods);

  const agentA = boxA.context.revision.agentId;
  const stalledAuthA = Promise.withResolvers<boolean>();
  let stallA = true;
  boxA.proxy.bindRenewalAuthorizer(async (_source, agentId) => {
    if (agentId === agentA && stallA) {
      // Intentionally ignore signal to simulate a non-cooperative PostgreSQL/IAM stall.
      return stalledAuthA.promise;
    }
    return true;
  });

  const refreshSecret = (name: string) =>
    boxA.resources.get(`Secret/${name}-refresh`) as V1Secret | undefined;
  const deliveredVersion = (name: string) => {
    const encoded = refreshSecret(name)?.data?.["tokens.json"];
    return (
      encoded && JSON.parse(Buffer.from(encoded, "base64").toString()).tokens[sourceRef.id].version
    );
  };

  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const v1 = randomUUID();
  let resolveCount = 0;
  const resolveV1 = async () => {
    resolveCount += 1;
    return { version: v1, credential: "token-" + v1, expiresAt: expiry };
  };

  const startedAt = performance.now();
  await assert.rejects(
    boxA.proxy.notifyCredentialUpdated(
      { sourceRef, version: v1 },
      resolveV1,
      AbortSignal.timeout(40),
    ),
    (error: unknown) => (error as Error | undefined)?.name === "TimeoutError",
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 5_000, `expected bounded abort, took ${elapsedMs}ms`);
  assert.equal(deliveredVersion(boxB.name), v1);
  assert.equal(deliveredVersion(boxA.name), undefined);
  const resolvesAfterReject = resolveCount;

  // Resolving Box A's hung renewalAuthorizer after abort must NOT invoke resolve() or write Box A's Secret.
  stalledAuthA.resolve(true);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(resolveCount, resolvesAfterReject);
  assert.equal(deliveredVersion(boxA.name), undefined);

  // Subsequent renewals on the Source still advance Box B cleanly.
  const v2 = randomUUID();
  const resolveV2 = async () => ({ version: v2, credential: "token-" + v2, expiresAt: expiry });
  stallA = false;
  await boxA.proxy.notifyCredentialUpdated({ sourceRef, version: v2 }, resolveV2, t.signal);
  assert.equal(deliveredVersion(boxB.name), v2);
  assert.equal(deliveredVersion(boxA.name), v2);
});

test("Strands Box notifyCredentialUpdated scopes delivery to recipient when provided and rejects malformed recipient", async (t) => {
  const boxA = await stagedDirectBox(t, 1);
  const sourceRef = boxA.oauth[0]!.binding.sourceRef;
  const boxB = await stagedDirectBox(t, 1, sourceRef.id);
  for (const [key, resource] of boxB.resources) {
    boxA.resources.set(key, resource);
  }
  boxA.pods.push(...boxB.pods);

  const agentA = boxA.context.revision.agentId;
  const revA = boxA.context.revision.id;
  const agentB = boxB.context.revision.agentId;
  const authorizedAgents: string[] = [];
  boxA.proxy.bindRenewalAuthorizer(async (_source, agentId) => {
    authorizedAgents.push(agentId);
    return agentId === agentA;
  });

  const refreshSecret = (name: string) =>
    boxA.resources.get(`Secret/${name}-refresh`) as V1Secret | undefined;
  const deliveredVersion = (name: string) => {
    const encoded = refreshSecret(name)?.data?.["tokens.json"];
    return (
      encoded && JSON.parse(Buffer.from(encoded, "base64").toString()).tokens[sourceRef.id].version
    );
  };

  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const v1 = randomUUID();
  await assert.rejects(
    boxA.proxy.notifyCredentialUpdated(
      { sourceRef, version: v1 },
      async () => ({ version: v1, credential: "token-" + v1, expiresAt: expiry }),
      t.signal,
    ),
    /Stop the Strands Box execution/,
  );
  assert.equal(deliveredVersion(boxA.name), v1);
  assert.equal(deliveredVersion(boxB.name), undefined);
  assert.ok(authorizedAgents.includes(agentB));

  // Targeted retry scoped to Box A updates ONLY Box A, never authorizes or writes Box B, and resolves cleanly.
  authorizedAgents.length = 0;
  const v2 = randomUUID();
  await boxA.proxy.notifyCredentialUpdated(
    { sourceRef, version: v2, recipient: { agentId: agentA, revisionId: revA } },
    async () => ({ version: v2, credential: "token-" + v2, expiresAt: expiry }),
    t.signal,
  );
  assert.equal(deliveredVersion(boxA.name), v2);
  assert.equal(deliveredVersion(boxB.name), undefined);
  assert.ok(authorizedAgents.length > 0);
  assert.ok(authorizedAgents.every((agentId) => agentId === agentA));

  // Malformed empty recipient is refused before resolving credential material.
  let resolved = 0;
  await assert.rejects(
    boxA.proxy.notifyCredentialUpdated(
      { sourceRef, version: v2, recipient: { agentId: "", revisionId: revA } },
      async () => {
        resolved += 1;
        return { version: v2, credential: "token-" + v2, expiresAt: expiry };
      },
      t.signal,
    ),
    /Strands Box credential delivery does not match the admitted execution/,
  );
  assert.equal(resolved, 0);
});

test("Strands Box renewal preserves the frozen policy across a change to ordinary defaults", async (t) => {
  const reordered = [...managedBoxSelection.excludedCidrs].reverse();
  const fixture = await createBoxRenewalAuthorizerFixture(
    t,
    [{ name: "docs", endpoints: [{ host: "docs.example.com", ports: [8443] }] }],
    reordered,
  );
  const { store, namespaceId, agentId, revisionId, authorize, oauthRef, combinedRevision } =
    fixture;
  assert.notEqual(
    fixture.currentRegistration.ref.configurationId,
    fixture.registration.ref.configurationId,
  );

  // The direct OAuth binding remains authorized even though neither Installation grants
  // ordinary access to its host. The new documentation grant requires redeployment.
  assert.equal(await authorize(oauthRef, agentId, revisionId, t.signal), true);
  const retained = await store.read((view) =>
    view.revisions.findRevision(namespaceId, agentId, revisionId),
  );
  assert.deepEqual(retained?.sandboxPolicy?.defaults, {});
  assert.deepEqual(retained?.credentialDeployment, combinedRevision.credentialDeployment);

  // An existing Pod still enforces its original list. A DNS grant could now
  // resolve to a newly protected address, even though the hostname is unchanged.
  const drift = await createBoxRenewalAuthorizerFixture(t, [], [...reordered, "192.168.57.200/32"]);
  assert.equal(
    await drift.authorize(drift.oauthRef, drift.agentId, drift.revisionId, t.signal),
    false,
  );
});

test("staticUpdateGuard bounds hung Kubernetes probes with DependencyUnavailableError and OCCTokenServiceDriver skips redundant static push when requiresRuntimeRetirementForStaticUpdate is true", async (t) => {
  const fixture = await createBoxRenewalAuthorizerFixture(t);
  const { store, installation, runtime, grantDriver, grantProxy, registration, namespaceId } =
    fixture;

  // Create an unbound static Source so targets.length === 0 and box.requireSourceUnused runs directly.
  const controller = new OpenClawController(installation, {
    state: store,
    driverConfigurations: [
      {
        capability: "sandbox",
        driverId: grantDriver.id,
        implementation: "strands-box",
        definition: {
          configurationSchema: StrandsBoxSandboxDriver.configurationSchema,
          validateConfiguration: StrandsBoxSandboxDriver.validateConfiguration,
          configurationContributions: [SandboxNetworkPolicyConfiguration],
        },
      },
    ],
  });
  controller.installDriver(registration, ["sandbox", "credential_proxy"]);
  const installedOwner = await installTokenServiceDriver(
    controller,
    {
      ...runtime,
      nativeCredentialDelivery: {
        kind: "strands-box",
        sandbox: grantDriver,
        proxy: grantProxy,
      },
      sandboxDriver: grantDriver,
      sandboxRegistration: registration,
      credentialDeliveryRegistration: registration,
    },
    store,
    { staticUpdateProbeTimeoutMs: 40 },
  );
  assert.ok(installedOwner instanceof OCCTokenServiceDriver);

  const staticSource = await installedOwner.createSource(
    {
      type: "static",
      namespaceId,
      name: "Probe timeout static",
      secret: "initial-static-secret-1234",
      config: {},
      lifecycleConfig: { settings: {} },
    },
    t.signal,
  );
  const sourceInstance = {
    sourceRef: { kind: "credential_source" as const, namespaceId, id: staticSource.id },
    tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
  };

  // (1) Hung K8s probe inside staticUpdateGuard times out promptly with DependencyUnavailableError.
  const hungProbe = t.mock.method(
    grantProxy,
    "requireSourceUnused",
    async () => new Promise<void>(() => undefined),
  );
  try {
    const startedAt = performance.now();
    await assert.rejects(
      installedOwner.updateSource(
        sourceInstance,
        { secret: "rotated-static-secret-5678" },
        t.signal,
      ),
      (error: unknown) => {
        assert.ok(error instanceof DependencyUnavailableError);
        assert.match(error.message, /Timed out verifying retirement of the static credential/);
        return true;
      },
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 5_000, `expected bounded staticUpdateGuard probe, took ${elapsedMs}ms`);
  } finally {
    hungProbe.mock.restore();
  }

  // (2) OCCTokenServiceDriver.updateSource skips post-commit notifyCredentialUpdated when
  // requiresRuntimeRetirementForStaticUpdate === true, and calls it when undefined.
  const secretDriver = createTestSecretDriver();
  const instanceId = randomUUID();
  const localStore = new InMemoryPlatformState();
  await localStore.transact(async (unit) => {
    await unit.installations.createInstallation(installation);
    await unit.installations.selectTokenServiceInstance({
      id: instanceId,
      driverId: "occ",
      storeIdentity: "local-store",
    });
    await unit.namespaces.createNamespace({
      id: namespaceId,
      name: "static-push-test",
      status: "ready",
      createdAt: new Date().toISOString(),
    });
  });

  let boxNotifyCalls = 0;
  const boxOwner = new OCCTokenServiceDriver(
    "occ",
    installation.id,
    secretDriver,
    instanceId,
    localStore,
    {
      requiresRuntimeRetirementForStaticUpdate: true,
      async notifyCredentialUpdated() {
        boxNotifyCalls += 1;
      },
    },
  );
  const boxStatic = await boxOwner.createSource(
    {
      type: "static",
      namespaceId,
      name: "Box static",
      secret: "box-static-initial-1234",
      config: {},
      lifecycleConfig: { settings: {} },
    },
    t.signal,
  );
  await boxOwner.updateSource(
    {
      sourceRef: { kind: "credential_source", namespaceId, id: boxStatic.id },
      tokenServiceInstanceId: instanceId,
    },
    { secret: "box-static-rotated-5678" },
    t.signal,
  );
  assert.equal(boxNotifyCalls, 0);

  let liveNotifyCalls = 0;
  const liveOwner = new OCCTokenServiceDriver(
    "occ",
    installation.id,
    secretDriver,
    instanceId,
    localStore,
    {
      async notifyCredentialUpdated() {
        liveNotifyCalls += 1;
      },
    },
  );
  await liveOwner.updateSource(
    {
      sourceRef: { kind: "credential_source", namespaceId, id: boxStatic.id },
      tokenServiceInstanceId: instanceId,
    },
    { secret: "box-static-rotated-9012" },
    t.signal,
  );
  assert.equal(liveNotifyCalls, 1);
});

test("staged Box inspects and observes frozen oce-public-git-reads policy even after admin opts out for new revisions", async (t) => {
  const { staged, stagedOptions, deployment, configurationId } = await stagedStockFixture();
  const publicDriver = new StrandsBoxSandboxDriver(stagedOptions, {
    ...managedBoxSelection,
    id: deployment.driver.id,
  });
  const admittedPolicy = publicDriver.admitNetworkPolicy([], 1);
  assert.deepEqual(admittedPolicy.defaults, {
    [STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME]: strandsBoxPublicGitReadRule(),
  });
  const publicRevision = {
    ...staged,
    revision: {
      ...staged.revision,
      sandboxPolicy: admittedPolicy,
    },
  };

  // Switch to an opted-out driver (sandboxNetworkPolicyDefaults: []) to verify the saved revision
  // still provisions, passes inspectLauncher/stagedTarget, and observes its frozen public Git policy.
  const optedOutDriver = new StrandsBoxSandboxDriver(stagedOptions, {
    ...managedBoxSelection,
    id: deployment.driver.id,
    sandboxNetworkPolicyDefaults: [],
  });
  assert.equal(optedOutDriver.publicGitReadsEnabled, false);
  const { resourceName: name, namespaceName: namespace } =
    optedOutDriver.harnessResource(publicRevision);
  const transportToken = "synthetic-transport-pubgit";
  const podUid = randomUUID();
  const directory = await temporaryDirectory(t, "oce-box-pubgit-");
  const tls = createListenerTls(directory, podUid, name, namespace);
  const port = await listen(
    t,
    createServer(tls, (_req, res) => {
      res.end(JSON.stringify({ state: "starting" }));
    }),
  );
  const {
    client: kubernetes,
    resources,
    pods,
    create,
  } = createStrandsBoxKubernetesStore({
    guardedCreate: true,
    onDuplicateCreate: "conflict",
    patchMode: "replace",
  });
  const serviceAddress = Reflect.get(optedOutDriver, "harnessServiceAddress").bind(optedOutDriver);
  Object.assign(optedOutDriver, {
    observer: Promise.resolve(kubernetes),
    harnessServiceAddress: async (...args: unknown[]) => {
      await serviceAddress(...args);
      return "localhost:" + port;
    },
    gatewayRoute: async () => ({ host: "gateway.oce.svc", port: 18789, egress: {} }),
  });
  const labels = {
    "openclaw.dev/namespace": publicRevision.namespace.id,
    "openclaw.dev/agent": publicRevision.revision.agentId,
    "openclaw.dev/revision": publicRevision.revision.id,
  };
  const transport = publicRevision.requirements.environment.find(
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

  const context = {
    ...publicRevision,
    dispatchStagedWrite: allowStagedWrite,
    kubernetes,
    signal: new AbortController().signal,
  };
  const targetRef = await optedOutDriver.provisionStagedHarness(context);
  const configMap = resources.get(`ConfigMap/${name}`) as V1ConfigMap;
  const policy = configMap.data?.["policy.dw"] ?? "";
  const toml = configMap.data?.["box.toml"] ?? "";
  for (const predicate of PUBLIC_GIT_READ_CEDAR_PREDICATES) {
    assert.ok(policy.includes(predicate));
  }
  assert.equal(toml.includes("[egress.github_git]"), false);

  const deploymentObj = resources.get(`Deployment/${name}`)!;
  const deploymentLabels = deploymentObj.metadata?.labels ?? {};
  const rs = create({
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    metadata: {
      name: `${name}-rs`,
      namespace,
      labels: deploymentLabels,
      ownerReferences: [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          name,
          uid: deploymentObj.metadata!.uid!,
          controller: true,
        },
      ],
    },
  });
  const rsUid = rs.metadata!.uid!;
  pods.push({
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: `${name}-pod`,
      namespace,
      uid: podUid,
      labels: deploymentLabels,
      ownerReferences: [
        {
          apiVersion: "apps/v1",
          kind: "ReplicaSet",
          name: `${name}-rs`,
          uid: rsUid,
          controller: true,
        },
      ],
    },
    status: { phase: "Running" },
  } as KubernetesObject);
  create({
    apiVersion: "v1",
    kind: "ConfigMap",
    immutable: true,
    metadata: {
      name: `${name}-listener`,
      namespace,
      labels: deploymentLabels,
    },
    data: {
      deploymentUid: deploymentObj.metadata!.uid!,
      podUid,
      certificate: tls.cert,
    },
  } as KubernetesObject);

  const inspected = await optedOutDriver.stagedTarget(context, { targetRef, configurationId });
  assert.equal(inspected.podUid, podUid);
  const observation = await optedOutDriver.observeNetworkPolicy!(context, admittedPolicy);
  assert.equal(observation.matches, true);
  assert.equal(observation.state, "pending");
  assert.equal(observation.policyVersion, "1");
});
