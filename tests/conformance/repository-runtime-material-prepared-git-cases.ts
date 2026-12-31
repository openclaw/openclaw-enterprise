import { RevisionGatewayConfigurationError } from "../../apps/controller/src/drivers/compute/configuration-failure.ts";
import { ConfigurationHarnessError } from "../../packages/occ/src/index.ts";
import {
  isFixtureNetworkPolicy,
  type FixtureDeployment,
  type FixtureNetworkPolicy,
} from "./repository-runtime-material-kubernetes-fixture.ts";
import { parseRecord } from "./repository-runtime-material-observations.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  runtimeBinding,
  fixture,
  present,
  codexAppServer,
  recordField,
  jsonRecord,
} from "./repository-runtime-material-fixture.ts";
import { preparedNativeDocument } from "./repository-runtime-material-observations.ts";

function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

test("Dedicated repository custody and networking belong only to Codex", async () => {
  const f = await fixture("dedicated");
  f.revision.configuration.tools = { exec: { pathPrepend: ["/operator/bin"] } };
  const original = JSON.stringify(f.revision.configuration);
  const identity = { name: "example[bot]", email: "123+example[bot]@users.noreply.github.com" };
  await f.driver.prepareRevision(f.revision, {
    ...f.context([runtimeBinding()]),
    resolveGitCommitIdentity: async () => identity,
  });
  const agent = f.requireConsumer();
  const gateway = present(f.deployments().find((deployment) => deployment !== agent));
  const gatewayConfiguration = parseRecord(preparedNativeDocument(f));
  // Compute owns the hook callback and Gateway's local logical workspace
  // independently of repository credential custody.
  // The Gateway can guide this protected session without receiving its repository credentials.
  delete codexAppServer(gatewayConfiguration).nativeHookRelay;
  const expectedGatewayConfiguration = parseRecord(original);
  const defaults = recordField(recordField(expectedGatewayConfiguration, "agents"), "defaults");
  defaults.workspace = "/home/node/workspace";
  // Compute requires explicit proxy scopes independently of repository material.
  recordField(
    recordField(recordField(expectedGatewayConfiguration, "gateway"), "auth"),
    "trustedProxy",
  ).requiredHeaders = ["x-openclaw-scopes"];
  // Compute translates the saved API-key destination into Codex's provider-qualified model.
  defaults.model = "codex/openai-compatible/gpt-5";
  defaults.models = {
    "codex/openai-compatible/gpt-5": recordField(defaults, "models")["codex/gpt-5"],
  };
  const codexProvider = recordField(
    recordField(recordField(expectedGatewayConfiguration, "models"), "providers"),
    "codex",
  );
  codexProvider.nativeCodexRouting = true;
  const { models } = codexProvider;
  assert.ok(isArray(models));
  jsonRecord(models[0]).id = "openai-compatible/gpt-5";
  expectedGatewayConfiguration.skills = {
    load: { extraDirs: ["/usr/local/lib/oce/skills/github-repository-rest"] },
  };
  assert.deepEqual(
    gatewayConfiguration,
    expectedGatewayConfiguration,
    "the separate Gateway receives public repository guidance without execution settings",
  );
  assert.equal(JSON.stringify(f.revision.configuration), original);
  const assertGatewayIsolated = (deployment: FixtureDeployment) => {
    const pod = deployment.spec.template.spec;
    assert.equal(
      deployment.metadata.annotations["openclaw.dev/repository-material-generation"],
      undefined,
    );
    assert.ok(pod.volumes.every(({ name }) => !name.startsWith("repository-material")));
    assert.ok(pod.initContainers.every(({ name }) => name !== "prepare-repository-material"));
    for (const container of pod.containers) {
      assert.ok(
        container.env.every(
          ({ name, value }) =>
            name !== "OPENAI_API_KEY" &&
            name !== "OPENCLAW_GATEWAY_TOKEN" &&
            name !== "OCE_GIT_COMMIT_IDENTITY" &&
            !value?.includes("repository-credentials"),
        ),
      );
      assert.ok(
        container.volumeMounts.every(({ name }) => !name.startsWith("repository-material")),
      );
    }
  };
  assertGatewayIsolated(gateway);
  const environment = agent.spec.template.spec.containers[0].env;
  const launchIdentity = present(
    environment.find(({ name }) => name === "OCE_GIT_COMMIT_IDENTITY")?.value,
  );
  assert.deepEqual(JSON.parse(Buffer.from(launchIdentity, "base64").toString("utf8")), identity);
  await f.driver.prepareRevision(f.revision, {
    ...f.context([runtimeBinding()]),
    resolveGitCommitIdentity: async () =>
      assert.fail("reconciliation must reuse the launch identity"),
  });
  assert.deepEqual(
    f.requireConsumer().spec.template.spec.containers[0].env,
    environment,
    "reconciliation must preserve the Harness launch inputs",
  );
  assert.ok(environment.some(({ name }) => name === "OPENAI_API_KEY"));
  assert.match(
    present(environment.find(({ name }) => name === "PATH")?.value),
    /^\/opt\/oce\/repository-credentials\/bin:/,
  );
  const configuredPeer = {
    to: [
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "credentials" } },
        podSelector: { matchLabels: { app: "credentials" } },
      },
    ],
    ports: [{ protocol: "TCP", port: 8443 }],
  };
  f.markReady();
  await f.driver.activateRevision(f.revision, f.context([runtimeBinding()]));
  const policies = [...f.objects.values()].filter(isFixtureNetworkPolicy);
  const repositoryPolicies = policies.filter((policy) =>
    policy.spec.egress?.some((rule) => isDeepStrictEqual(rule, configuredPeer)),
  );
  assert.equal(
    repositoryPolicies.length,
    2,
    "preparation and activation both permit the configured repository peer",
  );
  for (const policy of repositoryPolicies) {
    assert.equal(policy.spec.podSelector.matchLabels["openclaw.dev/workload-role"], "agent");
    assert.equal(policy.spec.podSelector.matchLabels["openclaw.dev/revision"], f.revision.id);
  }
  assertGatewayIsolated(
    present(
      f.deployments().find((deployment) => deployment.metadata.name === gateway.metadata.name),
    ),
  );
  const damaged = structuredClone(f.requireConsumer());
  const variables = damaged.spec.template.spec.containers[0].env;
  present(variables.find(({ name }) => name === "OCE_GIT_COMMIT_IDENTITY")).value = Buffer.from(
    JSON.stringify({ ...identity, name: "unsafe\n[credential]" }),
  ).toString("base64");
  f.save(damaged);
  await f.driver.prepareRevision(f.revision, f.context([runtimeBinding()]));
  assert.ok(
    f
      .requireConsumer()
      .spec.template.spec.containers[0].env.every(({ name }) => name !== "OCE_GIT_COMMIT_IDENTITY"),
    "malformed retained identity must not block Git or inject configuration",
  );
});

async function preparedIngressFixture({
  hostname,
  servicePort = 443,
  targetPort = 8443,
}: {
  hostname?: string;
  servicePort?: number;
  targetPort?: number;
} = {}) {
  const worker = {
    "app.kubernetes.io/name": "openclaw-enterprise",
    "app.kubernetes.io/instance": "oce",
    "app.kubernetes.io/component": "worker",
  };
  const f = await fixture("dedicated", undefined, {
    preparedRepositoryIngress: true,
    repositoryPodLabels: worker,
  });
  const name = "openclaw-enterprise-prepared-repository-ingress";
  const metadata = { name, namespace: "credentials", uid: "policy-uid", resourceVersion: "1" };
  const start = { podSelector: { matchLabels: worker }, policyTypes: ["Ingress"], ingress: [] };
  const savePolicy = (spec: FixtureNetworkPolicy["spec"]) =>
    f.save({ kind: "NetworkPolicy", metadata, spec });
  savePolicy(start);
  f.save({
    kind: "Service",
    metadata: {
      namespace: "credentials",
      name: "git",
      ...(hostname === undefined
        ? {}
        : { annotations: { "openclaw.dev/repository-credentials-hostname": hostname } }),
    },
    spec: {
      type: "ClusterIP",
      selector: worker,
      ports: [{ port: servicePort, targetPort, protocol: "TCP" }],
    },
  });
  const networking = f.clients.networking;
  const read = async () => (await networking.readNamespacedNetworkPolicy(metadata)).spec;
  const prepare = (origin?: string) =>
    f.driver.prepareRevision(f.revision, f.context([runtimeBinding(undefined, undefined, origin)]));
  return { f, worker, metadata, start, savePolicy, networking, read, prepare };
}

test("prepared Git admits only the dedicated Harness peer and retires it without evicting another Agent", async () => {
  const { f, worker, metadata, savePolicy, networking, read, prepare } =
    await preparedIngressFixture({
      hostname: "git.credentials.svc.cluster.local",
    });
  const revision = f.revision;
  assert.throws(
    () =>
      f.driver.validateRepositoryCredentials({
        id: "openclaw",
        version: "1.0.0",
        mode: "embedded",
      }),
    /dedicated Compute-owned Codex Harness/,
  );

  const replace = networking.replaceNamespacedNetworkPolicy;
  let writes = 0;
  let other:
    | NonNullable<NonNullable<FixtureNetworkPolicy["spec"]["ingress"]>[number]["_from"]>[number]
    | undefined;
  networking.replaceNamespacedNetworkPolicy = async (request) => {
    if (request.name !== metadata.name) {
      return replace(request);
    }
    const spec = structuredClone(request.body.spec);
    if (++writes === 1) {
      // Another Agent wins the update. Compute must preserve its exact peer on the conflict.
      other = present(spec.ingress?.[0]?._from?.[0]);
      const labels = present(other.podSelector?.matchLabels);
      labels["openclaw.dev/agent"] = "another-agent";
      labels["openclaw.dev/revision"] = "another-revision";
      metadata.resourceVersion = "2";
      savePolicy(spec);
      throw Object.assign(new Error("conflict"), { statusCode: 409 });
    }
    assert.equal(request.body.metadata.resourceVersion, metadata.resourceVersion);
    metadata.resourceVersion = String(writes + 1);
    savePolicy(spec);
    if (writes === 2) {
      throw new Error("lost policy response");
    }
    return networking.readNamespacedNetworkPolicy(metadata);
  };
  await assert.rejects(prepare(), /lost policy response/);
  await prepare();
  assert.equal(writes, 2, "a lost response must be resolved by observation, with no second grant");
  f.markReady();
  await f.driver.activateRevision(revision, f.context([runtimeBinding()]));
  assert.equal(writes, 2);
  const { ingress, ...destination } = await read();
  assert.deepEqual(destination, { podSelector: { matchLabels: worker }, policyTypes: ["Ingress"] });
  const expected = {
    "openclaw.dev/agent": revision.agentId,
    "openclaw.dev/namespace": revision.namespaceId,
    "openclaw.dev/revision": revision.id,
    "openclaw.dev/service-principal": revision.servicePrincipalId,
    "openclaw.dev/workload-role": "agent",
    "openclaw.dev/network-profile": "broad-egress-v1",
  };
  // Match both halves of Kubernetes' AND peer selector to the actual dedicated Pod template.
  // This excludes gateways, sibling Agents, stale revisions and another Kubernetes namespace.
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(f.requireConsumer().spec.template.metadata.labels[key], value, key);
  }
  const peer = {
    namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": f.namespace } },
    podSelector: { matchLabels: expected },
  };
  const ports = [{ port: 8443, protocol: "TCP" }];
  assert.deepEqual(ingress, [{ _from: [other, peer], ports }]);

  f.observePods(() => f.setPods([]));
  await f.driver.retireRevision(revision);
  assert.deepEqual((await read()).ingress, [{ _from: [other], ports }]);

  // Namespace retirement prunes the last peer. No peers must mean no rule, not an empty 'from'.
  await f.driver.deleteNamespace({
    id: revision.namespaceId,
    name: "Repository material tenant",
    status: "deleting",
    createdAt: revision.createdAt,
  });
  assert.deepEqual((await read()).ingress, []);
});

test("prepared Git leaves out the gh api publication skill", async () => {
  const { f, prepare } = await preparedIngressFixture({
    hostname: "git.credentials.svc.cluster.local",
  });
  await prepare();
  // The prepared sender opens drafts with oce-github, which the gh api skill never mentions.
  const gateway = parseRecord(preparedNativeDocument(f));
  assert.equal(gateway.skills, undefined);
});

test("prepared Git refuses malformed skills at admission while omitting the gh api skill", async () => {
  const { f, prepare } = await preparedIngressFixture({
    hostname: "git.credentials.svc.cluster.local",
  });
  for (const [skills, message] of [
    [[], "Configuration setting skills must be an object."],
    [
      { load: { extraDirs: "/operator/skills" } },
      "Configuration setting skills.load.extraDirs must be an array of strings.",
    ],
  ] as const) {
    assert.throws(
      () =>
        f.driver.admitRevision({
          ...f.revision,
          configuration: { ...f.revision.configuration, skills },
        }),
      (error) => {
        assert.ok(error instanceof ConfigurationHarnessError);
        assert.ok(error instanceof RevisionGatewayConfigurationError);
        assert.equal(error.code, "INVALID_GATEWAY_CONFIGURATION");
        assert.equal(error.message, message);
        return true;
      },
    );
  }
  const admission = f.driver.admitRevision(f.revision);
  if (admission !== undefined) {
    f.revision.compute.admission = admission;
  }
  await prepare();
  const gateway = parseRecord(preparedNativeDocument(f));
  assert.equal(gateway.skills, undefined);

  // An already-admitted Dedicated Codex revision with malformed skills fails cleanly
  // before touching repository material or ingress, even when the broker Service is absent.
  for (const [skills, message] of [
    [[], "Configuration setting skills must be an object."],
    [
      { load: { extraDirs: "/operator/skills" } },
      "Configuration setting skills.load.extraDirs must be an array of strings.",
    ],
  ] as const) {
    const stored = await preparedIngressFixture({});
    stored.f.revision.configuration = {
      ...stored.f.revision.configuration,
      skills,
    };
    const expectedRefusal = (error: unknown) => {
      assert.ok(error instanceof ConfigurationHarnessError);
      assert.ok(error instanceof RevisionGatewayConfigurationError);
      assert.equal(error.code, "INVALID_GATEWAY_CONFIGURATION");
      assert.equal(error.message, message);
      assert.deepEqual(stored.f.driver.describePrepareRevisionFailure(error), {
        code: "INVALID_GATEWAY_CONFIGURATION",
        stage: "prepare_revision",
        errorClass: "RevisionGatewayConfigurationError",
        message,
      });
      return true;
    };
    await assert.rejects(stored.prepare(), expectedRefusal);
    assert.deepEqual(
      stored.f.apiCalls,
      [],
      "prepared Git preparation must reject malformed stored skills before Kubernetes API calls",
    );
    await assert.rejects(
      stored.f.driver.activateRevision(stored.f.revision, stored.f.context([runtimeBinding()])),
      expectedRefusal,
    );
    assert.deepEqual(
      stored.f.apiCalls,
      [],
      "prepared Git activation must reject malformed stored skills before Kubernetes API calls",
    );
  }

  // Explicit extraDirs: null continues to be accepted at admission and preparation.
  const legacy = await fixture("dedicated");
  legacy.revision.configuration = {
    ...legacy.revision.configuration,
    skills: { load: { extraDirs: null } },
  };
  const legacyAdmission = legacy.driver.admitRevision(legacy.revision);
  if (legacyAdmission !== undefined) {
    legacy.revision.compute.admission = legacyAdmission;
  }
  await legacy.driver.prepareRevision(legacy.revision, legacy.context([runtimeBinding()]));
  const legacyGateway = parseRecord(preparedNativeDocument(legacy));
  const legacySkills = legacyGateway.skills as { load?: { extraDirs?: unknown } } | undefined;
  assert.deepEqual(legacySkills?.load?.extraDirs, [
    "/usr/local/lib/oce/skills/github-repository-rest",
  ]);
});

test("prepared Git keeps reconciling a revision the previous worker prepared with the gh api skill", async () => {
  // The previous worker rendered the skill into this immutable ConfigMap.
  const previous = await fixture("dedicated");
  await previous.driver.prepareRevision(previous.revision, previous.context([runtimeBinding()]));
  const retained = [...previous.objects.values()].filter(
    (object) => object.kind === "ConfigMap" && object.data?.["openclaw.json"] !== undefined,
  );
  assert.equal(retained.length, 1);
  const { f, prepare } = await preparedIngressFixture({
    hostname: "git.credentials.svc.cluster.local",
  });
  for (const object of retained) {
    f.save(structuredClone(object));
  }
  const skill = preparedNativeDocument(f);
  assert.match(skill, /github-repository-rest/);

  // Maintenance prepares the same active revision again: the retained document stays.
  await prepare();
  assert.equal(preparedNativeDocument(f), skill);

  // Any other difference from a rendering Compute can produce is still refused.
  const document = parseRecord(skill);
  document.logging = { level: "debug" };
  const [configMap] = retained;
  f.save({
    ...structuredClone(present(configMap)),
    data: { "openclaw.json": JSON.stringify(document) },
  });
  await assert.rejects(prepare(), /invalid immutable Kubernetes ConfigMap/);
});

test("prepared Git binds the session origin to the selected broker Service", async (t) => {
  const custom = "git.credentials.svc.cluster.internal";
  for (const scenario of [
    { name: "custom cluster domain", hostname: custom, origin: custom, admitted: true },
    { name: "foreign suffix", hostname: custom, origin: "git.credentials.svc.attacker.example" },
    { name: "missing Service hostname", origin: custom },
    { name: "wrong Service port", hostname: custom, origin: custom, servicePort: 444 },
    { name: "wrong worker port", hostname: custom, origin: custom, targetPort: 9443 },
  ]) {
    await t.test(scenario.name, async () => {
      const { read, prepare, start } = await preparedIngressFixture(scenario);
      const preparing = prepare(`https://${scenario.origin}`);
      if (scenario.admitted) {
        await preparing;
        assert.equal((await read()).ingress?.[0]?._from?.length, 1);
      } else {
        await assert.rejects(preparing, /selected broker/);
        assert.deepEqual(await read(), start, "a refused origin must not admit a broker peer");
      }
    });
  }
});

test("Dedicated Codex redeploys without the expired predecessor's Git material", async (t) => {
  const { f } = await preparedIngressFixture({ hostname: "git.credentials.svc.cluster.local" });
  const originalContext = f.context([runtimeBinding()]);
  await f.driver.prepareRevision(f.revision, originalContext);
  f.markReady();
  await f.driver.activateRevision(f.revision, originalContext);
  assert.equal(f.secrets().length, 1);
  assert.ok(
    f
      .requireConsumer()
      .spec.template.spec.initContainers.some(({ name }) => name === "prepare-repository-material"),
  );

  const storageClaims = () =>
    Object.fromEntries(
      f
        .deployments()
        .map(({ spec: { template } }) => [
          present(template.metadata.labels["openclaw.dev/workload-role"]),
          present(
            template.spec.volumes.find(({ persistentVolumeClaim }) => persistentVolumeClaim)
              ?.persistentVolumeClaim?.claimName,
          ),
        ]),
    );
  const modelCredential = () => {
    const { env } = f.requireConsumer().spec.template.spec.containers[0];
    const ref = present(env.find(({ name }) => name === "OPENAI_API_KEY")?.valueFrom?.secretKeyRef);
    const secret = present(f.objects.get(`Secret:${f.namespace}:${present(ref.name)}`));
    return { name: secret.metadata.name, value: present(secret.data?.[ref.key]) };
  };
  const originalClaims = storageClaims();
  assert.ok(originalClaims.gateway && originalClaims.agent);
  assert.notEqual(originalClaims.gateway, originalClaims.agent);
  const originalModel = modelCredential();

  // The new revision has no bindings. The expired predecessor's Pods disappear
  // through the fixture's Pod list, as they would during a normal stop.
  const expiresAt = present(f.revision.repositoryCredentials).deadlineWallMs;
  t.mock.method(Date, "now", () => expiresAt + 1);
  f.observePods(() => f.setPods([]));
  await f.driver.stopRevision(f.revision);
  f.observePods(() => {});
  const successor = { ...f.revision, id: "revision-without-git", revision: 2 };
  delete successor.repositoryCredentials;
  const successorContext = f.context(undefined);
  f.enroll(successor);
  await f.driver.prepareRevision(successor, successorContext);
  f.markReady();
  assert.equal((await f.driver.prepareRevision(successor, successorContext)).ready, true);
  await f.driver.activateRevision(successor, successorContext);

  assert.deepEqual(storageClaims(), originalClaims);
  assert.ok(
    !f.calls.some(
      ({ operation, kind }) => operation === "delete" && kind === "PersistentVolumeClaim",
    ),
    "redeployment preserves the Agent's storage",
  );
  const selectedModel = modelCredential();
  assert.notEqual(selectedModel.name, originalModel.name, "the model Secret is revision-owned");
  assert.ok(selectedModel.value === originalModel.value, "retain the selected model credential");
  assert.equal(f.secrets().length, 0);
  for (const { spec } of f.deployments()) {
    assert.equal(spec.template.metadata.labels["openclaw.dev/revision"], successor.id);
    const { volumes, initContainers, containers } = spec.template.spec;
    assert.ok(
      containers.every(({ volumeMounts }) =>
        volumeMounts.every(({ mountPath }) => mountPath !== "/run/oce/repository-credentials"),
      ),
      "the successor must not mount the predecessor's repository material",
    );
    assert.ok(volumes.every(({ name }) => !name.startsWith("repository-material")));
    assert.ok(initContainers.every(({ name }) => !name.startsWith("prepare-repository-")));
  }
});
