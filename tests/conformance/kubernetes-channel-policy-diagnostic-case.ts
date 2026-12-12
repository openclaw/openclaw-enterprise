import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mock } from "node:test";
import { CHANNEL_EGRESS_IMAGE } from "../../apps/controller/src/drivers/compute/kubernetes/channel-egress-policy.ts";
import type { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createOccLogger, createWorkerLogEmitter } from "../../apps/controller/src/logging.ts";
import { ControllerWorker } from "../../apps/controller/src/worker.ts";
import type { ClaimedWork } from "../../packages/occ/src/index.ts";
import { channelEgressOptions, slackChannelDrivers } from "../helpers/channel-egress.ts";
import { admitRevisionHarness } from "../helpers/kubernetes-routed-scenarios.mjs";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";

const require = createRequire(new URL("../../apps/controller/package.json", import.meta.url));
const { Pool } = require("pg") as typeof import("pg");

export async function checkChannelPolicyDiagnostic() {
  const egress = {
    ...channelEgressOptions,
    listenerPortEnd: channelEgressOptions.listenerPortStart,
  };
  const { driver, revision, namespace, objects, clients, context, records } = workspaceSetupFixture(
    false,
    true,
    undefined,
    {
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        channelEgress: egress,
      },
    },
    { channelDrivers: slackChannelDrivers },
  );
  const historical = { ...structuredClone(revision), id: "rev_historical", revision: 1 };
  const serving = { ...structuredClone(revision), id: "rev_serving", revision: 2 };
  admitRevisionHarness(driver, historical);
  admitRevisionHarness(driver, serving);
  Object.assign(revision, { revision: 3 });
  Object.assign(revision.configuration, { channels: { slack: { enabled: true } } });
  admitRevisionHarness(driver, revision);
  const fleetLabel = { "openclaw.dev/channel-egress-fleet": egress.gatewayName };
  const serviceSelector = {
    "gateway.envoyproxy.io/owning-gateway-name": egress.gatewayName,
    "gateway.envoyproxy.io/owning-gateway-namespace": egress.gatewayNamespace,
    "app.kubernetes.io/name": "envoy",
  };
  const conflictUid = "c2f8e23b-ac46-4603-bb6c-85178b0412fb";
  const ignoredUid = "2db405a6-5aea-4e83-b27d-565ebfa8bb8d";
  const publicCidr = "1.1.1.1/32";
  const policy = (name: string, uid: string, agentId: string) => ({
    kind: "NetworkPolicy",
    metadata: { name, namespace, uid },
    spec: {
      podSelector: { matchLabels: { "openclaw.dev/agent": agentId } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ ipBlock: { cidr: publicCidr } }], ports: [{ port: 443 }] }],
    },
  });
  const conflicting = policy("fixture-conflicting-egress", conflictUid, revision.agentId);
  const openshellSupervisorPolicy = (
    name: string,
    uid: string,
    podSelector: Record<string, unknown>,
  ) => ({
    kind: "NetworkPolicy",
    metadata: {
      name,
      namespace,
      uid,
      labels: {
        "openshell.ai/managed-by": "openshell",
        "openshell.ai/component": "sandbox-supervisor-egress",
      },
    },
    spec: { podSelector, policyTypes: ["Egress"], egress: [{}] },
  });
  const openshellSupervisorPolicies = [
    openshellSupervisorPolicy(
      "openshell-sandbox-supervisors",
      "6ac522df-508b-4a76-9b6d-7804f7531c96",
      { matchLabels: { "openshell.ai/boundary-role": "supervisor" } },
    ),
    // Equivalent positive selectors must remain disjoint from Gateways as well.
    openshellSupervisorPolicy("openshell-supervisors-in", "19b779be-a737-4c80-8ef6-e681fa6002f1", {
      matchExpressions: [
        { key: "openshell.ai/boundary-role", operator: "In", values: ["supervisor"] },
      ],
    }),
    openshellSupervisorPolicy(
      "openshell-supervisors-exists",
      "e6c3eaeb-f2ec-459f-b5c5-c067e8f8231c",
      { matchExpressions: [{ key: "openshell.ai/boundary-role", operator: "Exists" }] },
    ),
  ];
  const resources = [
    {
      kind: "Gateway",
      metadata: {
        name: egress.gatewayName,
        namespace: egress.gatewayNamespace,
        uid: "fleet-uid",
        labels: fleetLabel,
      },
    },
    {
      kind: "Service",
      metadata: {
        name: egress.serviceName,
        namespace: egress.envoyNamespace,
        uid: "service-uid",
        labels: fleetLabel,
      },
      spec: {
        selector: serviceSelector,
        ports: [{ port: egress.listenerPortStart, targetPort: egress.listenerPortStart }],
        clusterIP: "10.0.0.20",
      },
    },
    {
      kind: "Pod",
      metadata: {
        name: "envoy",
        namespace: egress.envoyNamespace,
        uid: "pod-uid",
        labels: serviceSelector,
      },
      spec: { containers: [{ name: "envoy", image: CHANNEL_EGRESS_IMAGE }] },
      status: { podIP: "10.0.0.21", conditions: [{ type: "Ready", status: "True" }] },
    },
    policy("fixture-unrelated-egress", ignoredUid, "another-agent"),
    ...openshellSupervisorPolicies,
    conflicting,
  ];
  for (const object of resources) {
    objects.set(`${object.kind}:${object.metadata.namespace}:${object.metadata.name}`, object);
  }
  const gatewayKey = `Gateway:${egress.gatewayNamespace}:${egress.gatewayName}`;
  const gateway = objects.get(gatewayKey)!;
  const conflictKey = `NetworkPolicy:${namespace}:${conflicting.metadata.name}`;
  // Give the reserved slot its API-server identity so Compute can activate it. Losing
  // the Gateway at that point makes the real waitInstalled fail before any HTTP request.
  const writeSlot = (slot: {
    kind: string;
    metadata: { name: string; namespace: string; resourceVersion?: string };
  }) => {
    assert.equal(slot.kind, "EnvoyPatchPolicy");
    const stored = {
      ...slot,
      metadata: {
        ...slot.metadata,
        uid: "slot-uid",
        resourceVersion: String(Number(slot.metadata.resourceVersion ?? 0) + 1),
      },
    };
    objects.set(`${slot.kind}:${slot.metadata.namespace}:${slot.metadata.name}`, stored);
    return stored;
  };
  Object.assign(clients.objects, {
    async list(_version: string, kind: string, target: string) {
      return {
        items: [...objects.values()].filter(
          (object) => object.kind === kind && object.metadata.namespace === target,
        ),
      };
    },
    async create(slot: Parameters<typeof writeSlot>[0], ...args: unknown[]) {
      return slot.kind === "EnvoyPatchPolicy"
        ? writeSlot(slot)
        : Reflect.apply(clients.objects.patch, clients.objects, [slot, ...args]);
    },
    async replace(slot: Parameters<typeof writeSlot>[0]) {
      const stored = writeSlot(slot);
      objects.delete(gatewayKey);
      return stored;
    },
  });

  const now = new Date();
  const claim: ClaimedWork = {
    kind: "lifecycle",
    idempotencyKey: `agent_revision:${revision.id}:reconcile`,
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    revisionId: revision.id,
    actorId: "authorized-actor",
    state: "claimed",
    claimToken: "fixture-claim",
    leaseExpiresAt: new Date(now.valueOf() + 5000),
    availableAt: now,
    createdAt: now,
    updatedAt: now,
    attemptCount: 1,
    ageMs: 0,
  };
  const output: string[] = [];
  const logger = createOccLogger({
    component: "occ-worker",
    destination: {
      write: (line) => {
        output.push(line);
      },
    },
  });
  // Advance a monotonic clock inside the real Gateway and Harness waits, so including
  // the Gateway, a historical sweep or a failed shutdown changes the observed duration.
  let elapsed = performance.now();
  let failStop = true;
  let harnessMs = 17;
  const clock = mock.method(performance, "now", () => elapsed);
  // Simulate latency at the Credential Proxy cleanup boundary. This revision has no
  // staged credentials, so the real cleanup returns immediately.
  const compute = driver as unknown as KubernetesComputeDriver;
  const remove = compute["removeStagedCredentialDeployment"].bind(compute);
  let delayedRemoval = false;
  compute["removeStagedCredentialDeployment"] = (...args: Parameters<typeof remove>) => {
    if (args[0] === serving) {
      delayedRemoval = true;
      elapsed += 200;
    }
    return remove(...args);
  };
  const listPods = clients.core.listNamespacedPod;
  clients.core.listNamespacedPod = async (request) => {
    const selector = request.labelSelector ?? "";
    if (selector.includes("openclaw.dev/workload-role=gateway")) {
      elapsed += 100;
    } else if (selector.includes("openclaw.dev/workload-role=agent")) {
      elapsed += harnessMs;
      if (failStop && selector.includes(`openclaw.dev/revision=${serving.id}`)) {
        throw Object.assign(new Error("Harness stop refused"), { statusCode: 403 });
      }
    }
    return listPods(request);
  };
  const pool = new Pool();
  try {
    const worker = new ControllerWorker({
      pool,
      computeDriver: driver,
      emit: createWorkerLogEmitter(logger),
    });
    // The work item has already passed revision admission. Only Kubernetes transport and the
    // database operations for its current claim and recorded predecessor are substituted.
    Object.assign(worker["queue"], { heartbeat: async () => claim });
    const revisions = [historical, serving, revision];
    let activeRevisionId: string | undefined = serving.id;
    const unit = {
      credentialSources: { markCredentialWithdrawalRevoked: async () => undefined },
      namespaces: { lockNamespace: async () => undefined },
      agents: {
        lockAgent: async () => ({ activeRevisionId }),
        findPredecessorReplacement: async () => undefined,
        recordPredecessorReplacement: async (_ns: string, _agent: string, operation: object) => ({
          ...operation,
          stoppingAt: now.toISOString(),
        }),
      },
      revisions: {
        listRevisionMetadata: () => revisions,
        findRevision: (_ns: string, _agent: string, id: string) =>
          revisions.find((r) => r.id === id),
      },
    };
    Object.assign(worker["state"], {
      read: async (read: (view: unknown) => unknown) => read(unit),
      transactWithQueue: (run: (u: unknown, queue: unknown) => unknown) =>
        run(unit, worker["queue"]),
    });
    const { workspaceSetup: _setup, ...prepareContext } = context;
    const generic =
      "An additive NetworkPolicy permits direct public egress from a channel Gateway.";
    const unavailable = "The managed channel egress Gateway is unavailable.";
    worker["workOrigins"].set(claim, performance.now());
    const prepare = async (pass: number, message: string) => {
      worker["deployTimings"].beginPass(claim.idempotencyKey);
      await assert.rejects(worker["prepareRevision"](claim, revision, prepareContext), { message });
      worker["emitRevisionCompletion"](
        claim,
        { outcome: "retry", code: "DEPENDENCY_UNAVAILABLE" },
        undefined,
      );
      const completed = JSON.parse(output.at(-1)!);
      assert.equal(completed.event, "worker.completed");
      assert.equal(completed.deployPasses, pass);
      if (message !== "Harness stop refused") {
        assert.ok(
          Number.isSafeInteger(completed.channelPrepareMs) && completed.channelPrepareMs >= 0,
        );
      }
      return completed;
    };
    const failed = await prepare(1, "Harness stop refused");
    assert.equal(Object.hasOwn(failed, "predecessorHarnessStopMs"), false);
    failStop = false;
    const first = await prepare(2, generic);
    assert.ok(delayedRemoval);
    assert.equal(first.predecessorHarnessStopMs, 17);
    assert.equal(Object.hasOwn(first, "channelWaitInstalledMs"), false);
    assert.equal(
      records.some(({ kind }) => kind === "Deployment"),
      false,
    );
    const diagnostic = output
      .map((line) => JSON.parse(line))
      .find(
        ({ event, step }) =>
          event === "worker.compute-prepare-failed" && step === "gateway_channel_network_policy",
      );
    assert.equal(diagnostic?.step, "gateway_channel_network_policy");
    assert.equal(diagnostic?.message, `${generic} Inspect NetworkPolicy UID ${conflictUid}.`);
    assert.ok(!output.join("").includes(ignoredUid));
    assert.ok(!output.join("").includes(conflicting.metadata.name));
    assert.ok(!output.join("").includes(publicCidr));

    // Failed preparation repeats the sweep. A same-tick successful shutdown has a real zero.
    harnessMs = 0;
    objects.delete(conflictKey);
    const waiting = await prepare(3, unavailable);
    assert.equal(waiting.predecessorHarnessStopMs, 0);
    assert.ok(Number.isSafeInteger(waiting.channelWaitInstalledMs));
    assert.ok(waiting.channelWaitInstalledMs >= 0);
    assert.ok(waiting.channelWaitInstalledMs <= waiting.channelPrepareMs);
    objects.set(gatewayKey, gateway);
    objects.set(conflictKey, conflicting);
    // With no serving revision the sweep is historical. Neither prior timing carries over.
    activeRevisionId = undefined;
    const later = await prepare(4, generic);
    assert.equal(Object.hasOwn(later, "predecessorHarnessStopMs"), false);
    assert.equal(Object.hasOwn(later, "channelWaitInstalledMs"), false);

    const emit = createWorkerLogEmitter(logger);
    for (const value of [-1, 1.5, "17", Number.MAX_SAFE_INTEGER + 1]) {
      emit({ event: "worker.completed", predecessorHarnessStopMs: value });
      assert.equal(Object.hasOwn(JSON.parse(output.at(-1)!), "predecessorHarnessStopMs"), false);
    }
    emit({ event: "worker.compute-prepare-failed", predecessorHarnessStopMs: 17 });
    assert.equal(Object.hasOwn(JSON.parse(output.at(-1)!), "predecessorHarnessStopMs"), false);
  } finally {
    clock.mock.restore();
    await pool.end();
  }
}
