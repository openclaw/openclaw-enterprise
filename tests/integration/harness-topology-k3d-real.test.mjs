import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, openSync, renameSync, writeFileSync } from "node:fs";
import test from "node:test";
import {
  arrangeProductionTopology,
  assertActualModelTurn,
  assertInvalidHarnessAuthStaysUnready,
  assertDedicatedAgentsInstructionsInFreshSession,
  assertDedicatedNativeChildRelay,
  assertReservedModelBindingDenied,
  assertDedicatedToEmbeddedCutover,
  assertDedicatedWorkspaceResources,
  assertDedicatedWorkspaceRuntime,
  assertDedicatedSkillSources,
  assertDeniedConnection,
  assertEmbeddedCreatesNoHarnessWorkspaceClaim,
  assertGatewayPodContinuity,
  assertInterruptedGatewayTurnResumes,
  assertGatewayPrivateResources,
  assertNativeReferenceNegativeControl,
  assertPrivateStateInitContainer,
  assertSameNamespaceSourceSharing,
  assertSecretApiNegativeRows,
  assertSourceRotationAndRedeploy,
  assertStartupFailureDeploymentStatusDurable,
  assertUnauthorizedCodexSocket,
  hash,
  inspectProjectedIdentity,
  inspectWorkloadEnvironment,
  kubectl,
  modelPrefix,
  requiresProductionCluster,
  resource,
  resources,
  secretRotationProbe,
} from "../helpers/harness-topology-k3d-real.mjs";
import { boundedTeardown } from "../helpers/bounded-teardown.ts";

// The runner hands the capability to this file, not to other cases or descendants.
const case2ReceiptBinding = process.env.OCC_TEST_K3D_CASE2_PHASE_FILE;
delete process.env.OCC_TEST_K3D_CASE2_PHASE_FILE;

// The topology registers its platform Namespace delete before the worker and port-forward stops.
// Run them newest-first, each bounded and all attempted (finding 1711).
const topologyTeardown = (testContext) =>
  boundedTeardown(testContext, { label: "production topology teardown" });

test(
  "production Default user deploys embedded OpenClaw in the default Namespace with owner grants",
  { ...requiresProductionCluster, timeout: 900_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    // First in this file: each case's teardown deletes its tenant namespace, and Default users
    // create Agents only in default, so this case must be the one that creates the Installation.
    // The Installation configuration declares the Default users Roles, Group, and bindings. The
    // caller is an ordinary account the administrator created, which joined the default-user
    // Group as it was created. It creates the model Source, Configuration, and Agent in default
    // and deploys with no other grant; arrangeProductionTopology asserts its Owner bindings and
    // the deploy-written grant.
    const topology = await arrangeProductionTopology(context, "embedded", undefined, {
      defaultUser: true,
    });
    assert.equal(topology.harnessPod, undefined, "embedded execution must not create a Codex Pod");
    assert.equal(topology.gatewayPod.spec.serviceAccountName, topology.agentServiceName);
    const environment = await inspectWorkloadEnvironment(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
    );
    // The deploy-written grant is what lets the worker project the owner's model Source.
    assert.equal(environment.OPENAI_API_KEY, true);
    // Parent checks: the owner reads its own deployment's status through its Agent binding.
    const deployment = await topology.request(
      "GET",
      `/namespaces/${topology.namespaceId}/agents/${topology.agent.id}/deployments/${topology.revision.id}`,
    );
    assert.equal(deployment.status, 200, JSON.stringify(deployment.error));
    assert.equal(deployment.data.status, "succeeded");
    await resource("networkpolicy", "default-deny", topology.placement);
    await assertActualModelTurn(topology);
  },
);

function openCase2Receipt(value) {
  let fd;
  try {
    if (!value || process.platform !== "linux") {
      return undefined;
    }
    const { path, dev, ino } = JSON.parse(value);
    if (typeof path !== "string" || !path.startsWith("/") || !/\/\.k3d-case2-[^/]+$/.test(path)) {
      return undefined;
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const owned = fstatSync(fd);
    if (
      owned.dev !== dev ||
      owned.ino !== ino ||
      owned.uid !== process.getuid() ||
      (owned.mode & 0o777) !== 0o700
    ) {
      throw new Error("case-2 receipt directory identity changed");
    }
    return fd;
  } catch {
    if (fd !== undefined) {
      closeSync(fd);
    }
    return undefined;
  }
}

test(
  "production dedicated Skill source uploads honor default and denied node-write policy",
  { ...requiresProductionCluster, timeout: 1_200_000 },
  async (testContext) => {
    const receiptFd = openCase2Receipt(case2ReceiptBinding);
    let phasePath = receiptFd === undefined ? undefined : `/proc/self/fd/${receiptFd}/case-2.json`;
    const phase = {
      version: 1,
      caseId: "dedicated-skill-source-policy",
      setupEntered: true,
      setupCompleted: false,
      bodyEntered: false,
      firstError: "unobserved",
      teardown: "unobserved",
    };
    const record = (update) => {
      Object.assign(phase, update);
      if (phasePath) {
        try {
          const temporary = `${phasePath}.tmp`;
          writeFileSync(temporary, JSON.stringify(phase), { flag: "wx", mode: 0o600 });
          renameSync(temporary, phasePath);
        } catch {
          // A receipt failure must not change the test or teardown result.
        }
      }
    };
    const teardown = boundedTeardown(testContext, {
      label: "production topology teardown",
      log(message) {
        // Bounded teardown invokes this before awaiting each owned cleanup.
        if (teardown.started && phase.teardown === "unobserved") {
          record({ teardown: "entered" });
        }
        process.stderr.write(`${message}\n`);
      },
      onOutcome(outcome) {
        record({
          teardown: { passed: "completed", failed: "failed", incomplete: "entered" }[outcome],
        });
        if (receiptFd !== undefined) {
          phasePath = undefined;
          try {
            closeSync(receiptFd);
          } catch {
            // Receipt release cannot override the original cleanup result.
          }
        }
      },
    });
    record({});
    try {
      const topology = await arrangeProductionTopology(teardown.context, "dedicated");
      record({ setupCompleted: true });
      record({ bodyEntered: true });
      await assertDedicatedSkillSources(topology);
    } catch (error) {
      try {
        let firstError = "other";
        if (error instanceof assert.AssertionError) {
          firstError = "assertion";
        } else if (error instanceof AggregateError) {
          firstError = "aggregate";
        } else if (error instanceof Error) {
          if (error.name === "TimeoutError" || error.code === "ETIMEDOUT") {
            firstError = "timeout";
          } else if (error.name === "AbortError" || error.code === "ABORT_ERR") {
            firstError = "abort";
          }
        }
        record({ firstError });
      } catch {
        // A thrown value can itself fail inspection. Preserve the original value.
      }
      throw error;
    }
  },
);

test(
  "production dedicated Codex preserves gateway conversations and retained images across Pod replacement",
  { ...requiresProductionCluster, timeout: 1_200_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
      gatewayPassword: true,
      nativeAdmin: { enabled: true },
      embeddedCutover: true,
    });
    assert.ok(topology.harnessPod, "dedicated production must start a real separate Codex Pod");
    assert.notEqual(topology.gatewayPod.metadata.uid, topology.harnessPod.metadata.uid);
    assert.equal(topology.gatewayPod.spec.serviceAccountName, topology.gatewayServiceName);
    assert.equal(topology.harnessPod.spec.serviceAccountName, topology.agentServiceName);
    assert.notEqual(
      topology.gatewayPod.spec.serviceAccountName,
      topology.harnessPod.spec.serviceAccountName,
    );
    assertPrivateStateInitContainer(topology.gatewayPod);
    assertPrivateStateInitContainer(topology.harnessPod);
    const harnessWorkspaceClaim = await assertDedicatedWorkspaceResources(topology);
    const privateClaim = await assertGatewayPrivateResources(topology);

    const [gatewayEnvironment, harnessEnvironment, gatewayIdentity, harnessIdentity] =
      await Promise.all([
        inspectWorkloadEnvironment(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
        inspectWorkloadEnvironment(topology.placement, topology.harnessPod.metadata.name),
        inspectProjectedIdentity(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
        inspectProjectedIdentity(topology.placement, topology.harnessPod.metadata.name),
      ]);
    assert.deepEqual(gatewayEnvironment, {
      OPENAI_API_KEY: false,
      [secretRotationProbe]: false,
      APP_SERVER_TOKEN: true,
      APP_SERVER_URL: true,
      OPENCLAW_GATEWAY_PASSWORD: true,
    });
    assert.deepEqual(harnessEnvironment, {
      OPENAI_API_KEY: true,
      [secretRotationProbe]: false,
      APP_SERVER_TOKEN: true,
      APP_SERVER_URL: false,
      OPENCLAW_GATEWAY_PASSWORD: false,
    });
    const modelProjection = topology.harnessPod.spec.containers[0].env.find(
      ({ name }) => name === "OPENAI_API_KEY",
    );
    assert.equal(modelProjection.valueFrom.secretKeyRef.optional ?? false, false);
    assert.equal(modelProjection.valueFrom.secretKeyRef.name.startsWith(`${modelPrefix}-`), false);
    assert.deepEqual(topology.revision.harnessAuth, topology.agent.harnessAuth);
    assert.deepEqual(topology.agent.harnessAuth, {
      method: "credential_source",
      sourceId: topology.secretApi.model.ref.id,
    });
    assert.equal(gatewayIdentity, null, "the dedicated gateway must never receive Agent identity");
    assert.equal(
      harnessIdentity.subject,
      `system:serviceaccount:${topology.placement}:${topology.agentServiceName}`,
    );
    assert.deepEqual(harnessIdentity.audience, ["openclaw-enterprise"]);
    const agentService = await resource("service", topology.agentServiceName, topology.placement);
    // The Service must select the Agent's ordinary network profile as well as
    // its exact revision, so provider-fenced workloads cannot become endpoints.
    assert.deepEqual(agentService.spec.selector, {
      "app.kubernetes.io/name": `${topology.agentServiceName}-rev-${hash(topology.revision.id)}`,
      "openclaw.dev/namespace": topology.agent.namespaceId,
      "openclaw.dev/agent": topology.agent.id,
      "openclaw.dev/revision": topology.revision.id,
      "openclaw.dev/workload-role": "agent",
      "openclaw.dev/network-profile": "broad-egress-v1",
    });
    const codexVersion = (
      await kubectl(
        "exec",
        topology.harnessPod.metadata.name,
        "--namespace",
        topology.placement,
        "--",
        "codex",
        "--version",
      )
    ).trim();
    const expectedCodexVersion = process.env.OCC_TEST_KUBERNETES_CODEX_VERSION ?? "0.164.0";
    assert.ok(codexVersion.includes(expectedCodexVersion));
    context.diagnostic(`dedicated: ${codexVersion}`);
    await assertUnauthorizedCodexSocket(topology);
    await resource("networkpolicy", "default-deny", topology.placement);
    const target = await resource("pod", topology.approvedClient, topology.platformNamespace);
    await assertDeniedConnection(
      topology.gatewayPlacement,
      topology.gatewayPod.metadata.name,
      target.status.podIP,
    );
    await assertDeniedConnection(
      topology.placement,
      topology.harnessPod.metadata.name,
      target.status.podIP,
    );
    process.stderr.write("k3d dedicated: topology ready; running a real model turn.\n");
    await assertActualModelTurn(topology);
    process.stderr.write("k3d dedicated: testing automatic interrupted-turn recovery.\n");
    await assertInterruptedGatewayTurnResumes(context, topology);
    process.stderr.write("k3d dedicated: model turn passed; testing normal workspace flows.\n");
    await assertDedicatedAgentsInstructionsInFreshSession(topology);
    await context.test("native child returns its own exact answer", async () => {
      await assertDedicatedNativeChildRelay(topology);
    });
    await assertDedicatedWorkspaceRuntime(context, topology, harnessWorkspaceClaim, privateClaim);
    await assertGatewayPodContinuity(context, topology, privateClaim);
    process.stderr.write("k3d dedicated: storage flows passed; testing credential recovery.\n");
    await assertInvalidHarnessAuthStaysUnready(context, topology);
    process.stderr.write(
      "k3d dedicated: credential recovery passed; testing legacy binding rejection.\n",
    );
    await assertReservedModelBindingDenied(topology);
    process.stderr.write("k3d dedicated: retained state and Pod replacement passed.\n");
    await assertDedicatedToEmbeddedCutover(context, topology);
  },
);

test(
  "production dedicated Pi answers Gateway turns from its own Pod and keeps the model key there",
  { ...requiresProductionCluster, timeout: 1_200_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
      gatewayPassword: true,
      harnessId: "pi",
    });
    // Pi runs in a separate Harness Pod with its own identity, like Dedicated Codex.
    assert.ok(topology.harnessPod, "dedicated Pi must start a real separate Harness Pod");
    assert.notEqual(topology.gatewayPod.metadata.uid, topology.harnessPod.metadata.uid);
    assert.equal(topology.harnessPod.spec.serviceAccountName, topology.agentServiceName);
    assertPrivateStateInitContainer(topology.harnessPod);
    await assertDedicatedWorkspaceResources(topology);

    // The model key reaches only the Pi Pod. The Gateway holds the Harness address and the
    // per-Agent transport token, and the Pi listener holds the same token to verify it.
    const [gatewayEnvironment, harnessEnvironment] = await Promise.all([
      inspectWorkloadEnvironment(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
      inspectWorkloadEnvironment(topology.placement, topology.harnessPod.metadata.name),
    ]);
    assert.deepEqual(gatewayEnvironment, {
      OPENAI_API_KEY: false,
      [secretRotationProbe]: false,
      APP_SERVER_TOKEN: true,
      APP_SERVER_URL: true,
      OPENCLAW_GATEWAY_PASSWORD: true,
    });
    assert.deepEqual(harnessEnvironment, {
      OPENAI_API_KEY: true,
      [secretRotationProbe]: false,
      APP_SERVER_TOKEN: true,
      APP_SERVER_URL: false,
      OPENCLAW_GATEWAY_PASSWORD: false,
    });

    // The pinned Pi packages come from the runtime image, and tini reaps pi-acp children.
    const piVersion = (
      await kubectl(
        "exec",
        topology.harnessPod.metadata.name,
        "--namespace",
        topology.placement,
        "--",
        "/opt/oce/pi-harness/node_modules/.bin/pi",
        "--version",
      )
    ).trim();
    assert.equal(piVersion, "1.10.0");
    const pidOne = await kubectl(
      "exec",
      topology.harnessPod.metadata.name,
      "--namespace",
      topology.placement,
      "--",
      "cat",
      "/proc/1/comm",
    );
    assert.equal(pidOne.trim(), "tini");

    // A caller without the Agent's transport token is refused before pi-acp starts.
    await assertUnauthorizedCodexSocket(topology);
    const target = await resource("pod", topology.approvedClient, topology.platformNamespace);
    await assertDeniedConnection(
      topology.placement,
      topology.harnessPod.metadata.name,
      target.status.podIP,
    );

    process.stderr.write("k3d dedicated Pi: topology ready; running a real model turn.\n");
    await assertActualModelTurn(topology);
    process.stderr.write("k3d dedicated Pi: model turn passed.\n");
  },
);

test(
  "production static Source powers embedded OpenClaw and preserves conversations across Pod replacement",
  { ...requiresProductionCluster, timeout: 900_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    const topology = await arrangeProductionTopology(context, "embedded", undefined, {
      legacyRuntimeCredentials: true,
    });
    assert.equal(topology.harnessPod, undefined, "embedded execution must not create a Codex Pod");
    assert.equal(topology.gatewayPod.spec.serviceAccountName, topology.agentServiceName);
    assert.equal((await resources("deployments", topology.placement)).length, 1);
    // Only the fixed model variable is bound, so the Gateway still records its owner key.
    assertPrivateStateInitContainer(topology.gatewayPod, { embeddedGatewayOwner: true });
    await assertEmbeddedCreatesNoHarnessWorkspaceClaim(topology);
    const privateClaim = await assertGatewayPrivateResources(topology);

    const [environment, identity] = await Promise.all([
      inspectWorkloadEnvironment(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
      inspectProjectedIdentity(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
    ]);
    assert.deepEqual(environment, {
      OPENAI_API_KEY: true,
      SECRET_ROTATION_PROBE: false,
      APP_SERVER_TOKEN: false,
      APP_SERVER_URL: false,
      OPENCLAW_GATEWAY_PASSWORD: true,
    });
    const modelProjection = topology.gatewayPod.spec.containers[0].env.find(
      ({ name }) => name === "OPENAI_API_KEY",
    );
    assert.equal(modelProjection.valueFrom.secretKeyRef.optional ?? false, false);
    assert.equal(modelProjection.valueFrom.secretKeyRef.name.startsWith(`${modelPrefix}-`), false);
    assert.deepEqual(topology.revision.harnessAuth, topology.agent.harnessAuth);
    assert.deepEqual(topology.agent.harnessAuth, {
      method: "credential_source",
      sourceId: topology.secretApi.model.ref.id,
    });
    assert.equal(
      identity.subject,
      `system:serviceaccount:${topology.placement}:${topology.agentServiceName}`,
    );
    assert.deepEqual(identity.audience, ["openclaw-enterprise"]);
    await resource("networkpolicy", "default-deny", topology.placement);
    const modelPolicy = await resource(
      "networkpolicy",
      `allow-agent-runtime-${hash(topology.agent.id)}`,
      topology.placement,
    );
    assert.equal(modelPolicy.spec.podSelector.matchLabels["openclaw.dev/workload-role"], "gateway");
    assert.equal(modelPolicy.spec.podSelector.matchLabels["openclaw.dev/agent"], topology.agent.id);
    assert.deepEqual(modelPolicy.spec.egress[0].ports, [{ protocol: "TCP", port: 443 }]);
    const target = await resource("pod", topology.approvedClient, topology.platformNamespace);
    await assertDeniedConnection(
      topology.placement,
      topology.gatewayPod.metadata.name,
      target.status.podIP,
    );
    await assertGatewayPodContinuity(context, topology, privateClaim);
    await assertInvalidHarnessAuthStaysUnready(context, topology);
  },
);

test(
  "production embedded OpenClaw uses a model Source alongside exact Namespace credential bindings",
  { ...requiresProductionCluster, timeout: 480_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    const topology = await arrangeProductionTopology(context, "embedded", undefined, {
      secretLifecycle: true,
    });
    assert.equal(topology.harnessPod, undefined, "embedded execution must not create a Codex Pod");
    assert.equal(topology.gatewayPod.spec.serviceAccountName, topology.agentServiceName);
    assert.equal((await resources("deployments", topology.placement)).length, 1);
    assertPrivateStateInitContainer(topology.gatewayPod);
    await assertEmbeddedCreatesNoHarnessWorkspaceClaim(topology);
    await assertGatewayPrivateResources(topology);

    const [environment, identity] = await Promise.all([
      inspectWorkloadEnvironment(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
      inspectProjectedIdentity(topology.gatewayPlacement, topology.gatewayPod.metadata.name),
    ]);
    assert.deepEqual(environment, {
      OPENAI_API_KEY: true,
      [secretRotationProbe]: true,
      APP_SERVER_TOKEN: false,
      APP_SERVER_URL: false,
      OPENCLAW_GATEWAY_PASSWORD: true,
    });
    const modelProjection = topology.gatewayPod.spec.containers[0].env.find(
      ({ name }) => name === "OPENAI_API_KEY",
    );
    assert.equal(modelProjection.valueFrom.secretKeyRef.name.startsWith(`${modelPrefix}-`), false);
    assert.equal(
      identity.subject,
      `system:serviceaccount:${topology.placement}:${topology.agentServiceName}`,
    );
    assert.deepEqual(identity.audience, ["openclaw-enterprise"]);
    await resource("networkpolicy", "default-deny", topology.placement);
    const modelPolicy = await resource(
      "networkpolicy",
      `allow-agent-runtime-${hash(topology.agent.id)}`,
      topology.placement,
    );
    assert.equal(modelPolicy.spec.podSelector.matchLabels["openclaw.dev/workload-role"], "gateway");
    assert.equal(modelPolicy.spec.podSelector.matchLabels["openclaw.dev/agent"], topology.agent.id);
    assert.deepEqual(modelPolicy.spec.egress[0].ports, [{ protocol: "TCP", port: 443 }]);
    const target = await resource("pod", topology.approvedClient, topology.platformNamespace);
    await assertDeniedConnection(
      topology.placement,
      topology.gatewayPod.metadata.name,
      target.status.podIP,
    );
    await assertActualModelTurn(topology);
    await assertSameNamespaceSourceSharing(context, topology);
    await assertSecretApiNegativeRows(context, topology);
    await assertSourceRotationAndRedeploy(context, topology);
    await assertNativeReferenceNegativeControl(context, topology);
  },
);

test(
  "production dedicated Codex startup failure status survives Pod deletion and controller restart with plugins disabled",
  { ...requiresProductionCluster, timeout: 660_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
      worker: { convergenceTimeoutMs: 60_000, maxAttempts: 100 },
    });
    await assertStartupFailureDeploymentStatusDurable(context, topology, { pluginsEnabled: false });
  },
);

test(
  "production dedicated Codex startup failure status survives Pod deletion and controller restart with plugins enabled",
  { ...requiresProductionCluster, timeout: 660_000 },
  async (testContext) => {
    const { context } = topologyTeardown(testContext);
    const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
      worker: { convergenceTimeoutMs: 60_000, maxAttempts: 100 },
    });
    await assertStartupFailureDeploymentStatusDurable(context, topology, { pluginsEnabled: true });
  },
);
