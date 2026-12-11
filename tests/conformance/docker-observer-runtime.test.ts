import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DockerComputeDriver } from "../../apps/controller/src/drivers/compute/docker/index.ts";
import { DockerObserverRuntime } from "../../apps/controller/src/drivers/compute/docker/observer-runtime.ts";
import type {
  ActiveObserverAttach,
  DockerObserverAttach,
  DockerObserverEngine,
} from "../../apps/controller/src/drivers/compute/docker/observer-runtime.ts";
import {
  decodeObserverAttachFrames,
  decodeObserverLifecycleRecords,
  decodeObserverReadinessRecord,
} from "../../apps/controller/src/drivers/compute/docker/observer-attach.ts";
import { createDockerObserverAttach } from "../../apps/controller/src/drivers/compute/docker/observer-attach-transport.ts";
import { ObserverExecutorFailure } from "../../packages/contracts/src/index.ts";
import type {
  ComputeDriver,
  ObserverExecutionContext,
} from "../../packages/contracts/src/index.ts";

const TARGET_ID = "c".repeat(64);
const NETWORK_ID = "d".repeat(64);
const OBSERVER_ID = "e".repeat(64);
const IMAGE_DIGEST = "sha256:" + "a".repeat(64);
const ENGINE_IMAGE_ID = "sha256:" + "b".repeat(64);
const MISMATCHED_ENGINE_IMAGE_ID = "sha256:" + "f".repeat(64);
const IMAGE_REFERENCE = "observer.test/runtime@" + IMAGE_DIGEST;
const PODMAN_CONFIG_IMAGE = "observer.test/runtime:qualification";

function observerContext(): Readonly<ObserverExecutionContext> {
  return {
    workId: "observer-work",
    namespaceId: "namespace-observer",
    agentId: "agent-observer",
    revisionId: "revision-observer",
    targetRole: "agent",
    plan: {
      backendVersion: "docker-observer-container-v1",
      qualificationId: "qualification-v1",
      image: {
        reference: IMAGE_REFERENCE,
        digest: IMAGE_DIGEST,
        qualificationId: "observer-image-v1",
      },
      observationScope: {
        kind: "dns",
        interfaceName: "eth0",
        filterIdentity: "dns-filter-v1",
      },
      limits: {
        maximumDurationMs: 60_000,
        maximumCapturedRecords: 100,
        maximumEncodedOutputBytes: 100_000,
      },
      cancellation: {
        kind: "claim_abort",
        gracePeriodMs: 5_000,
      },
      evidenceDestination: {
        contractId: "observer-evidence-v1",
        destinationId: "observer-destination-v1",
      },
      cleanupPolicy: "observer_first",
      securityProfile: {
        profileId: "observer-security-v1",
        capabilities: ["NET_RAW"],
        privileged: false,
      },
    },
  };
}

type EngineCall = { method: string; path: string; body?: unknown };
const engineCalls: EngineCall[] = [];

let observerHasEngineLabel = false;
let observerUsesPodmanImageRepresentation = false;
let observerUsesMismatchedEngineImageId = false;

const engine: DockerObserverEngine = async (method, path, body, _expected, _timeoutMs) => {
  engineCalls.push({ method, path, ...(body === undefined ? {} : { body }) });
  if (
    path === "/containers/expected-target/json" ||
    path === "/containers/" + TARGET_ID + "/json"
  ) {
    return {
      Id: TARGET_ID,
      State: { Running: true },
      Config: {
        Labels: {
          "org.openclaw.enterprise.managed": "true",
          "org.openclaw.enterprise.compute-driver": "docker",
          "org.openclaw.enterprise.namespace-id": "namespace-observer",
          "org.openclaw.enterprise.agent-id": "agent-observer",
          "org.openclaw.enterprise.revision-id": "revision-observer",
          "org.openclaw.enterprise.role": "agent",
        },
      },
      NetworkSettings: {
        Networks: {
          "expected-network": { NetworkID: NETWORK_ID },
        },
      },
    };
  }
  if (path === "/networks/expected-network") {
    return {
      Id: NETWORK_ID,
      Name: "expected-network",
      Labels: {
        "org.openclaw.enterprise.managed": "true",
        "org.openclaw.enterprise.compute-driver": "docker",
        "org.openclaw.enterprise.namespace-id": "namespace-observer",
      },
    };
  }
  if (method === "GET" && path === "/images/" + encodeURIComponent(IMAGE_REFERENCE) + "/json") {
    return { Id: ENGINE_IMAGE_ID };
  }
  if (method === "POST" && path === "/containers/create") {
    return { Id: OBSERVER_ID };
  }
  if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
    return "";
  }
  if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/stop?t=5") {
    return "";
  }
  if (method === "DELETE" && path === "/containers/" + OBSERVER_ID + "?force=true&v=true") {
    observerRemoved = true;
    return "";
  }
  if (path === "/containers/" + OBSERVER_ID + "/json") {
    if (observerRemoved) {
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    }
    return {
      Id: OBSERVER_ID,
      Image: observerUsesMismatchedEngineImageId ? MISMATCHED_ENGINE_IMAGE_ID : ENGINE_IMAGE_ID,
      Created: "2026-11-25T10:00:02.000Z",
      Config: {
        Image: observerUsesPodmanImageRepresentation ? PODMAN_CONFIG_IMAGE : IMAGE_REFERENCE,
        Labels: {
          "org.openclaw.enterprise.managed": "true",
          "org.openclaw.enterprise.compute-driver": "docker",
          "org.openclaw.enterprise.namespace-id": observerForeign
            ? "foreign-namespace"
            : "namespace-observer",
          "org.openclaw.enterprise.agent-id": "agent-observer",
          "org.openclaw.enterprise.revision-id": "revision-observer",
          "org.openclaw.enterprise.role": "observer",
          "org.openclaw.enterprise.observer-backend": "docker-observer-container-v1",
          "org.openclaw.enterprise.observer-target-role": "agent",
          "org.openclaw.enterprise.observer-invocation-id": "observer-work",
          "org.openclaw.enterprise.observer-expires-at": "2026-11-25T10:01:06.000Z",
          "org.openclaw.enterprise.observer-target-identity": TARGET_ID,
          ...(observerHasEngineLabel ? { "desktop.docker.io/wsl-distro": "fixture" } : {}),
        },
      },
      HostConfig: { NetworkMode: "container:" + TARGET_ID },
    };
  }
  if (path.startsWith("/containers/json?all=true&filters=")) {
    return observerAmbiguous
      ? [{ Id: OBSERVER_ID }, { Id: "f".repeat(64) }]
      : observerExists
        ? [{ Id: OBSERVER_ID }]
        : [];
  }
  throw new Error("Unexpected Docker observer Engine request: " + method + " " + path);
};

test("Docker observer runtime resolves the exact owned target", async () => {
  engineCalls.length = 0;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:00.000Z"),
  });
  const resolved = await runtime.resolveTarget(observerContext(), new AbortController().signal);
  assert.deepEqual(resolved, {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  });
  assert.deepEqual(engineCalls, [
    { method: "GET", path: "/containers/expected-target/json" },
    { method: "GET", path: "/networks/expected-network" },
  ]);
});

test("Docker observer target resolution accepts exact reverse network membership when target-side network identity differs", async () => {
  const alternateNetworkId = "b".repeat(60);
  const reverseMembershipEngine: DockerObserverEngine = async (_method, path) => {
    if (path === "/containers/expected-target/json") {
      return {
        Id: TARGET_ID,
        State: { Running: true },
        Config: {
          Labels: {
            "org.openclaw.enterprise.managed": "true",
            "org.openclaw.enterprise.compute-driver": "docker",
            "org.openclaw.enterprise.namespace-id": "namespace-observer",
            "org.openclaw.enterprise.agent-id": "agent-observer",
            "org.openclaw.enterprise.revision-id": "revision-observer",
            "org.openclaw.enterprise.role": "agent",
          },
        },
        NetworkSettings: { Networks: { "expected-network": { NetworkID: alternateNetworkId } } },
      };
    }
    if (path === "/networks/expected-network") {
      return {
        Id: NETWORK_ID,
        Name: "expected-network",
        Labels: {
          "org.openclaw.enterprise.managed": "true",
          "org.openclaw.enterprise.compute-driver": "docker",
          "org.openclaw.enterprise.namespace-id": "namespace-observer",
        },
        Containers: { [TARGET_ID]: {} },
      };
    }
    throw new Error("Unexpected reverse-membership fixture request: " + path);
  };
  const runtime = new DockerObserverRuntime({
    engine: reverseMembershipEngine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  assert.deepEqual(await runtime.resolveTarget(observerContext(), new AbortController().signal), {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:01.000Z",
  });
});

test("Docker observer target resolution rejects mismatched network identity without exact reverse network membership", async () => {
  const alternateNetworkId = "b".repeat(60);
  const foreignTargetId = "f".repeat(64);
  const reverseMembershipEngine: DockerObserverEngine = async (_method, path) => {
    if (path === "/containers/expected-target/json") {
      return {
        Id: TARGET_ID,
        State: { Running: true },
        Config: {
          Labels: {
            "org.openclaw.enterprise.managed": "true",
            "org.openclaw.enterprise.compute-driver": "docker",
            "org.openclaw.enterprise.namespace-id": "namespace-observer",
            "org.openclaw.enterprise.agent-id": "agent-observer",
            "org.openclaw.enterprise.revision-id": "revision-observer",
            "org.openclaw.enterprise.role": "agent",
          },
        },
        NetworkSettings: { Networks: { "expected-network": { NetworkID: alternateNetworkId } } },
      };
    }
    if (path === "/networks/expected-network") {
      return {
        Id: NETWORK_ID,
        Name: "expected-network",
        Labels: {
          "org.openclaw.enterprise.managed": "true",
          "org.openclaw.enterprise.compute-driver": "docker",
          "org.openclaw.enterprise.namespace-id": "namespace-observer",
        },
        Containers: { [foreignTargetId]: {} },
      };
    }
    throw new Error("Unexpected reverse-membership refusal fixture request: " + path);
  };
  const runtime = new DockerObserverRuntime({
    engine: reverseMembershipEngine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
  });
  await assert.rejects(
    runtime.resolveTarget(observerContext(), new AbortController().signal),
    /Docker observer target is not exclusively attached to its owned Namespace network/,
  );
});

test("Docker observer target resolution classifies an unavailable target", async () => {
  const unavailableEngine: DockerObserverEngine = async (_method, path) => {
    if (path === "/containers/missing-target/json") {
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    }
    if (path === "/networks/expected-network") {
      return {
        Id: NETWORK_ID,
        Name: "expected-network",
        Labels: {
          "org.openclaw.enterprise.managed": "true",
          "org.openclaw.enterprise.compute-driver": "docker",
          "org.openclaw.enterprise.namespace-id": "namespace-observer",
        },
      };
    }
    throw new Error("Unexpected unavailable-target fixture request: " + path);
  };
  const runtime = new DockerObserverRuntime({
    engine: unavailableEngine,
    targetContainerName: () => "missing-target",
    namespaceNetworkName: () => "expected-network",
  });
  await assert.rejects(
    runtime.resolveTarget(observerContext(), new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof ObserverExecutorFailure);
      assert.equal(error.phase, "target_resolution");
      assert.equal(error.kind, "unavailable");
      assert.equal(error.code, "OBSERVER_TARGET_UNAVAILABLE");
      return true;
    },
  );
});

test("Docker observer reconciliation remains unresolved when no observer exists", async () => {
  engineCalls.length = 0;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:02.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const reconciled = await runtime.reconcileObserverCreation(
    observerContext(),
    target,
    { invocationId: "observer-work", dispatchedAt: "2026-11-25T10:00:01.000Z" },
    new AbortController().signal,
  );
  assert.deepEqual(reconciled, { outcome: "unresolved" });
  assert.equal(
    engineCalls.some((call) => call.method === "POST" && call.path === "/containers/create"),
    false,
  );
});
let observerExists = false;

test("Docker observer reconciliation adopts the exact created observer", async () => {
  engineCalls.length = 0;
  observerExists = true;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:02.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const reconciled = await runtime.reconcileObserverCreation(
    observerContext(),
    target,
    { invocationId: "observer-work", dispatchedAt: "2026-11-25T10:00:01.000Z" },
    new AbortController().signal,
  );
  assert.deepEqual(reconciled, {
    outcome: "created",
    observer: {
      observerContainerId: OBSERVER_ID,
      createdAt: "2026-11-25T10:00:02.000Z",
    },
  });
  assert.equal(
    engineCalls.some((call) => call.method === "POST" && call.path === "/containers/create"),
    false,
  );
  observerExists = false;
});
let observerForeign = false;

test("Docker observer reconciliation rejects a foreign observer", async () => {
  engineCalls.length = 0;
  observerExists = true;
  observerForeign = true;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:02.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  await assert.rejects(
    runtime.reconcileObserverCreation(
      observerContext(),
      target,
      { invocationId: "observer-work", dispatchedAt: "2026-11-25T10:00:01.000Z" },
      new AbortController().signal,
    ),
    /ownership/,
  );
  observerForeign = false;
  observerExists = false;
});
let observerAmbiguous = false;

test("Docker observer reconciliation rejects ambiguous observers", async () => {
  engineCalls.length = 0;
  observerAmbiguous = true;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:02.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  await assert.rejects(
    runtime.reconcileObserverCreation(
      observerContext(),
      target,
      { invocationId: "observer-work", dispatchedAt: "2026-11-25T10:00:01.000Z" },
      new AbortController().signal,
    ),
    /ambiguous/,
  );
  observerAmbiguous = false;
});

test("Docker observer creation rejects an unqualified capability set before engine access", async () => {
  engineCalls.length = 0;
  const context = observerContext();
  Object.defineProperty(context.plan.securityProfile, "capabilities", { value: ["NET_ADMIN"] });
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  await assert.rejects(
    runtime.createObserver(context, target, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof ObserverExecutorFailure);
      assert.equal(error.phase, "observer_creation");
      assert.equal(error.kind, "refused");
      assert.equal(error.code, "OBSERVER_PLAN_REFUSED");
      return true;
    },
  );
  assert.equal(engineCalls.length, 0);
});

test("Docker observer creation tolerates an unrelated engine-injected label", async () => {
  engineCalls.length = 0;
  observerHasEngineLabel = true;
  try {
    const runtime = new DockerObserverRuntime({
      engine,
      targetContainerName: () => "expected-target",
      namespaceNetworkName: () => "expected-network",
      now: () => new Date("2026-11-25T10:00:01.000Z"),
    });
    const target = {
      targetContainerId: TARGET_ID,
      namespaceNetworkId: NETWORK_ID,
      targetIdentity: TARGET_ID,
      observedAt: "2026-11-25T10:00:00.000Z",
    };
    const created = await runtime.createObserver(
      observerContext(),
      target,
      new AbortController().signal,
    );
    assert.equal(created.observerContainerId, OBSERVER_ID);
  } finally {
    observerHasEngineLabel = false;
  }
});

test("Docker observer creation accepts the Podman inspected image representation", async () => {
  engineCalls.length = 0;
  observerUsesPodmanImageRepresentation = true;
  try {
    const runtime = new DockerObserverRuntime({
      engine,
      targetContainerName: () => "expected-target",
      namespaceNetworkName: () => "expected-network",
      now: () => new Date("2026-11-25T10:00:01.000Z"),
    });
    const target = {
      targetContainerId: TARGET_ID,
      namespaceNetworkId: NETWORK_ID,
      targetIdentity: TARGET_ID,
      observedAt: "2026-11-25T10:00:00.000Z",
    };
    const created = await runtime.createObserver(
      observerContext(),
      target,
      new AbortController().signal,
    );
    assert.equal(created.observerContainerId, OBSERVER_ID);
  } finally {
    observerUsesPodmanImageRepresentation = false;
  }
});
test("Docker observer creation rejects a mismatched immutable image identity", async () => {
  engineCalls.length = 0;
  observerUsesPodmanImageRepresentation = true;
  observerUsesMismatchedEngineImageId = true;
  try {
    const runtime = new DockerObserverRuntime({
      engine,
      targetContainerName: () => "expected-target",
      namespaceNetworkName: () => "expected-network",
      now: () => new Date("2026-11-25T10:00:01.000Z"),
    });
    const target = {
      targetContainerId: TARGET_ID,
      namespaceNetworkId: NETWORK_ID,
      targetIdentity: TARGET_ID,
      observedAt: "2026-11-25T10:00:00.000Z",
    };
    await assert.rejects(
      runtime.createObserver(observerContext(), target, new AbortController().signal),
      /Docker observer container identity is invalid\./,
    );
  } finally {
    observerUsesPodmanImageRepresentation = false;
    observerUsesMismatchedEngineImageId = false;
  }
});
test("Docker observer creation sends the constrained request for the exact target", async () => {
  engineCalls.length = 0;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const created = await runtime.createObserver(
    observerContext(),
    target,
    new AbortController().signal,
  );
  assert.deepEqual(created, {
    observerContainerId: OBSERVER_ID,
    createdAt: "2026-11-25T10:00:02.000Z",
  });
  const createCall = engineCalls.find(
    (call) => call.method === "POST" && call.path === "/containers/create",
  );
  assert.ok(createCall);
  const createBody = createCall.body as {
    Image?: string;
    Labels?: Record<string, string>;
    Cmd?: string[];
    HostConfig?: { NetworkMode?: string; CapAdd?: string[] };
  };
  assert.deepEqual(createBody.Cmd, [
    "--target-container-id",
    TARGET_ID,
    "--interface",
    "eth0",
    "--filter",
    "dns-filter-v1",
    "--maximum-duration-ms",
    "60000",
    "--maximum-captured-records",
    "100",
    "--maximum-encoded-output-bytes",
    "100000",
  ]);
  assert.equal(createBody.Image, IMAGE_REFERENCE);
  assert.equal(createBody.Labels?.["org.openclaw.enterprise.namespace-id"], "namespace-observer");
  assert.equal(createBody.Labels?.["org.openclaw.enterprise.agent-id"], "agent-observer");
  assert.equal(createBody.Labels?.["org.openclaw.enterprise.revision-id"], "revision-observer");
  assert.equal(createBody.Labels?.["org.openclaw.enterprise.role"], "observer");
  assert.equal(
    createBody.Labels?.["org.openclaw.enterprise.observer-backend"],
    "docker-observer-container-v1",
  );
  assert.equal(createBody.Labels?.["org.openclaw.enterprise.observer-target-role"], "agent");
  assert.equal(
    createBody.Labels?.["org.openclaw.enterprise.observer-invocation-id"],
    "observer-work",
  );
  assert.equal(
    createBody.Labels?.["org.openclaw.enterprise.observer-expires-at"],
    "2026-11-25T10:01:06.000Z",
  );
  assert.equal(createBody.Labels?.["org.openclaw.enterprise.observer-target-identity"], TARGET_ID);
  assert.equal(createBody.HostConfig?.NetworkMode, "container:" + TARGET_ID);
  assert.deepEqual(createBody.HostConfig?.CapAdd, ["NET_RAW"]);
});

test("Docker Compute exposes the inert observer runtime factory", () => {
  const driver = new DockerComputeDriver({
    images: { gateway: "gateway:test", agent: "agent:test" },
  });
  const compute: ComputeDriver = driver;
  const runtime = compute.createObserverExecutor?.();
  assert.ok(runtime);
  assert.ok(runtime instanceof DockerObserverRuntime);
  assert.equal(runtime.backendVersion, "docker-observer-container-v1");
});

let observerRemoved = false;

test("Docker observer cleanup verifies absence before target teardown", async () => {
  engineCalls.length = 0;
  observerExists = false;
  observerRemoved = false;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:03.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const cleanup = await runtime.cleanup(
    observerContext(),
    target,
    undefined,
    new AbortController().signal,
  );
  assert.deepEqual(cleanup, {
    reason: "observer_not_created",
    absenceVerifiedAt: "2026-11-25T10:00:03.000Z",
    targetTeardownAuthorized: true,
  });
  assert.equal(
    engineCalls.some((call) => call.method === "DELETE" || call.path.includes("/stop?")),
    false,
  );
});

test("Docker observer cleanup removes the exact owned observer before target teardown", async () => {
  engineCalls.length = 0;
  observerExists = true;
  observerRemoved = false;
  const runtime = new DockerObserverRuntime({
    engine,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:03.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = {
    observerContainerId: OBSERVER_ID,
    createdAt: "2026-11-25T10:00:02.000Z",
  };
  const cleanup = await runtime.cleanup(
    observerContext(),
    target,
    observer,
    new AbortController().signal,
  );
  assert.deepEqual(cleanup, {
    terminationRequestedAt: "2026-11-25T10:00:03.000Z",
    graceDeadline: "2026-11-25T10:00:08.000Z",
    forceRemovalOutcome: "removed",
    removalCompletedAt: "2026-11-25T10:00:03.000Z",
    absenceVerifiedAt: "2026-11-25T10:00:03.000Z",
    targetTeardownAuthorized: true,
  });
  const stopIndex = engineCalls.findIndex(
    (call) => call.method === "POST" && call.path === "/containers/" + OBSERVER_ID + "/stop?t=5",
  );
  const removeIndex = engineCalls.findIndex(
    (call) =>
      call.method === "DELETE" && call.path === "/containers/" + OBSERVER_ID + "?force=true&v=true",
  );
  assert.ok(stopIndex >= 0);
  assert.ok(removeIndex > stopIndex);
  assert.equal(observerRemoved, true);
  observerExists = false;
  observerRemoved = false;
});

test("Docker observer attach decoder separates bounded stdout and stderr frames", () => {
  const frame = (stream: number, payload: string) => {
    const body = Buffer.from(payload);
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const decoded = decodeObserverAttachFrames(
    Buffer.concat([frame(1, "ready\n"), frame(2, "diagnostic\n")]),
    { maximumStdoutBytes: 1024, maximumStderrBytes: 1024 },
  );
  assert.deepEqual(decoded, {
    stdout: Buffer.from("ready\n"),
    stderr: Buffer.from("diagnostic\n"),
  });
});

test("Docker observer attach decoder rejects hostile framing and stream bounds", () => {
  const frame = (stream: number, payload: string) => {
    const body = Buffer.from(payload);
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const declared = Buffer.alloc(8);
  declared[0] = 1;
  declared.writeUInt32BE(4, 4);

  const cases = [
    {
      name: "truncated header",
      input: Buffer.alloc(7),
      bounds: { maximumStdoutBytes: 1024, maximumStderrBytes: 1024 },
    },
    {
      name: "truncated payload",
      input: Buffer.concat([declared, Buffer.from("abc")]),
      bounds: { maximumStdoutBytes: 1024, maximumStderrBytes: 1024 },
    },
    {
      name: "unsupported stream",
      input: frame(0, "input"),
      bounds: { maximumStdoutBytes: 1024, maximumStderrBytes: 1024 },
    },
    {
      name: "stdout overflow",
      input: frame(1, "12345"),
      bounds: { maximumStdoutBytes: 4, maximumStderrBytes: 1024 },
    },
    {
      name: "stderr overflow",
      input: frame(2, "12345"),
      bounds: { maximumStdoutBytes: 1024, maximumStderrBytes: 4 },
    },
  ];

  for (const fixture of cases) {
    assert.throws(() => decodeObserverAttachFrames(fixture.input, fixture.bounds), fixture.name);
  }
});

test("Docker observer readiness decoder rejects malformed readiness records", () => {
  const valid = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const cases = [
    { name: "unterminated", stdout: Buffer.from(JSON.stringify(valid)) },
    {
      name: "extra record",
      stdout: Buffer.from(JSON.stringify(valid) + "\n" + JSON.stringify(valid) + "\n"),
    },
    {
      name: "wrong type",
      stdout: Buffer.from(JSON.stringify({ ...valid, type: "capture" }) + "\n"),
    },
    { name: "extra field", stdout: Buffer.from(JSON.stringify({ ...valid, extra: true }) + "\n") },
    {
      name: "empty interface",
      stdout: Buffer.from(JSON.stringify({ ...valid, interfaceName: "" }) + "\n"),
    },
    {
      name: "invalid timestamp",
      stdout: Buffer.from(JSON.stringify({ ...valid, readyAt: "not-a-timestamp" }) + "\n"),
    },
    {
      name: "noncanonical timestamp",
      stdout: Buffer.from(JSON.stringify({ ...valid, readyAt: "2026-11-26T10:00:00Z" }) + "\n"),
    },
  ];
  for (const fixture of cases) {
    assert.throws(() => decodeObserverReadinessRecord(fixture.stdout), fixture.name);
  }
});

test("Docker observer lifecycle decoder accepts readiness capture and terminal records", () => {
  const readiness = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const captures = [
    {
      type: "capture",
      observedAt: "2026-11-26T10:00:01.000Z",
      queryName: "example.com.",
      queryType: 1,
    },
    {
      type: "capture",
      observedAt: "2026-11-26T10:00:02.000Z",
      queryName: "example.net.",
      queryType: 28,
    },
  ];
  const terminal = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:02.000Z",
    terminalCompletedAt: "2026-11-26T10:00:03.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 2,
    encodedOutputBytes: captures.reduce(
      (total, record) => total + Buffer.byteLength(JSON.stringify(record)) + 1,
      0,
    ),
  };
  const stdout = Buffer.from(
    [readiness, ...captures, terminal].map((record) => JSON.stringify(record)).join("\n") + "\n",
  );

  assert.deepEqual(decodeObserverLifecycleRecords(stdout, { maximumCaptureBytes: 1000 }), {
    readiness,
    captures,
    captureBytes: Buffer.from(captures.map((record) => JSON.stringify(record) + "\n").join("")),
    terminal,
  });
});

test("Docker observer lifecycle decoder represents zero captures as zero bytes", () => {
  const readiness = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const terminal = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };
  const stdout = Buffer.from(JSON.stringify(readiness) + "\n" + JSON.stringify(terminal) + "\n");
  const decoded = decodeObserverLifecycleRecords(stdout, { maximumCaptureBytes: 1000 });
  assert.deepEqual(decoded.captures, []);
  assert.equal(decoded.captureBytes.length, 0);
  assert.equal(decoded.terminal.capturedRecordCount, 0);
  assert.equal(decoded.terminal.encodedOutputBytes, 0);
});

test("Docker observer lifecycle decoder rejects malformed out-of-order and oversized evidence", () => {
  const line = (record: unknown) => JSON.stringify(record) + "\n";
  const ready = { type: "readiness" };
  const capture = { type: "capture", queryName: "example.com." };
  const terminal = { type: "terminal" };
  const cases = [
    { name: "missing readiness", stdout: Buffer.from(line(terminal)), maximumCaptureBytes: 1024 },
    { name: "missing terminal", stdout: Buffer.from(line(ready)), maximumCaptureBytes: 1024 },
    {
      name: "duplicate readiness",
      stdout: Buffer.from(line(ready) + line(ready) + line(terminal)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "duplicate terminal",
      stdout: Buffer.from(line(ready) + line(terminal) + line(terminal)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "unexpected lifecycle record",
      stdout: Buffer.from(line(ready) + line({ type: "unknown" }) + line(terminal)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "record after terminal",
      stdout: Buffer.from(line(ready) + line(terminal) + line(capture)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "malformed json",
      stdout: Buffer.from(line(ready) + "{bad}\n" + line(terminal)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "unterminated final record",
      stdout: Buffer.from(line(ready) + JSON.stringify(terminal)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "oversized readiness",
      stdout: Buffer.from(line({ type: "readiness", value: "x".repeat(4096) }) + line(terminal)),
      maximumCaptureBytes: 1024,
    },
    {
      name: "oversized terminal",
      stdout: Buffer.from(line(ready) + line({ type: "terminal", value: "x".repeat(4096) })),
      maximumCaptureBytes: 1024,
    },
    {
      name: "capture overflow",
      stdout: Buffer.from(line(ready) + line(capture) + line(terminal)),
      maximumCaptureBytes: 1,
    },
    {
      name: "malformed utf8",
      stdout: Buffer.concat([
        Buffer.from(line(ready)),
        Buffer.from([0xff, 0x0a]),
        Buffer.from(line(terminal)),
      ]),
      maximumCaptureBytes: 1024,
    },
  ];

  for (const fixture of cases) {
    assert.throws(
      () =>
        decodeObserverLifecycleRecords(fixture.stdout, {
          maximumCaptureBytes: fixture.maximumCaptureBytes,
        }),
      fixture.name,
    );
  }
});

test("Docker observer lifecycle decoder rejects malformed UTF-8 even when replacement would remain valid JSON", () => {
  const readiness = Buffer.from('{"type":"readiness"}\n');
  const capturePrefix = Buffer.from('{"type":"capture","queryName":"');
  const captureSuffix = Buffer.from('"}\n');
  const terminal = Buffer.from('{"type":"terminal"}\n');
  const stdout = Buffer.concat([
    readiness,
    capturePrefix,
    Buffer.from([0xff]),
    captureSuffix,
    terminal,
  ]);

  assert.throws(() => decodeObserverLifecycleRecords(stdout, { maximumCaptureBytes: 1024 }), {
    name: "Error",
    message: "Docker observer stdout is not valid UTF-8.",
  });
});

test("Docker observer lifecycle decoder rejects records outside the exact evidence schemas", () => {
  const readiness = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const capture = {
    type: "capture",
    observedAt: "2026-11-26T10:00:01.000Z",
    queryName: "example.com.",
    queryType: 1,
  };
  const terminal = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 1,
    encodedOutputBytes: 100,
  };
  const without = (record: Record<string, unknown>, field: string) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));
  const line = (record: unknown) => JSON.stringify(record) + "\n";
  const stream = (ready: unknown, captured: unknown, done: unknown) =>
    Buffer.from(line(ready) + line(captured) + line(done));
  const cases = [
    {
      name: "readiness missing field",
      stdout: stream(without(readiness, "readyAt"), capture, terminal),
    },
    {
      name: "readiness additional field",
      stdout: stream({ ...readiness, unexpected: true }, capture, terminal),
    },
    {
      name: "capture missing field",
      stdout: stream(readiness, without(capture, "queryType"), terminal),
    },
    {
      name: "capture additional field",
      stdout: stream(readiness, { ...capture, unexpected: true }, terminal),
    },
    {
      name: "terminal missing field",
      stdout: stream(readiness, capture, without(terminal, "encodedOutputBytes")),
    },
    {
      name: "terminal additional field",
      stdout: stream(readiness, capture, { ...terminal, unexpected: true }),
    },
  ];

  for (const fixture of cases) {
    assert.throws(
      () => decodeObserverLifecycleRecords(fixture.stdout, { maximumCaptureBytes: 1024 }),
      fixture.name,
    );
  }
});

test("Docker observer lifecycle decoder rejects invalid evidence field values and types", () => {
  const readiness = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const capture = {
    type: "capture",
    observedAt: "2026-11-26T10:00:01.000Z",
    queryName: "example.com.",
    queryType: 1,
  };
  const terminal = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 1,
    encodedOutputBytes: 100,
  };
  const line = (record: unknown) => JSON.stringify(record) + "\n";
  const stream = (ready: unknown, captured: unknown, done: unknown) =>
    Buffer.from(line(ready) + line(captured) + line(done));
  const cases = [
    {
      name: "readiness target type",
      stdout: stream({ ...readiness, targetContainerId: 7 }, capture, terminal),
    },
    {
      name: "readiness empty interface",
      stdout: stream({ ...readiness, interfaceName: "" }, capture, terminal),
    },
    {
      name: "readiness timestamp type",
      stdout: stream({ ...readiness, readyAt: 7 }, capture, terminal),
    },
    {
      name: "capture timestamp type",
      stdout: stream(readiness, { ...capture, observedAt: 7 }, terminal),
    },
    {
      name: "capture query name type",
      stdout: stream(readiness, { ...capture, queryName: 7 }, terminal),
    },
    {
      name: "capture query type string",
      stdout: stream(readiness, { ...capture, queryType: "1" }, terminal),
    },
    {
      name: "capture invalid timestamp",
      stdout: stream(
        readiness,
        { ...capture, observedAt: "not-a-timestamp" },
        {
          ...terminal,
          encodedOutputBytes: Buffer.byteLength(
            line({ ...capture, observedAt: "not-a-timestamp" }),
          ),
        },
      ),
    },
    {
      name: "capture noncanonical timestamp",
      stdout: stream(
        readiness,
        { ...capture, observedAt: "2026-11-26T10:00:01Z" },
        {
          ...terminal,
          encodedOutputBytes: Buffer.byteLength(
            line({ ...capture, observedAt: "2026-11-26T10:00:01Z" }),
          ),
        },
      ),
    },
    {
      name: "capture query type negative",
      stdout: stream(readiness, { ...capture, queryType: -1 }, terminal),
    },
    {
      name: "capture query type above uint16",
      stdout: stream(readiness, { ...capture, queryType: 65536 }, terminal),
    },
    {
      name: "terminal timestamp type",
      stdout: stream(readiness, capture, { ...terminal, startedAt: 7 }),
    },
    {
      name: "invalid start outcome",
      stdout: stream(readiness, capture, { ...terminal, startOutcome: "unknown" }),
    },
    {
      name: "invalid stop outcome",
      stdout: stream(readiness, capture, { ...terminal, stopOutcome: "unknown" }),
    },
    {
      name: "bounds not array",
      stdout: stream(readiness, capture, { ...terminal, boundsReached: "duration" }),
    },
    {
      name: "invalid bound",
      stdout: stream(readiness, capture, { ...terminal, boundsReached: ["unknown"] }),
    },
    {
      name: "duplicate bound",
      stdout: stream(readiness, capture, { ...terminal, boundsReached: ["duration", "duration"] }),
    },
    {
      name: "negative record count",
      stdout: stream(readiness, capture, { ...terminal, capturedRecordCount: -1 }),
    },
    {
      name: "fractional record count",
      stdout: stream(readiness, capture, { ...terminal, capturedRecordCount: 1.5 }),
    },
    {
      name: "negative encoded bytes",
      stdout: stream(readiness, capture, { ...terminal, encodedOutputBytes: -1 }),
    },
    {
      name: "unsafe encoded bytes",
      stdout: stream(readiness, capture, {
        ...terminal,
        encodedOutputBytes: Number.MAX_SAFE_INTEGER + 1,
      }),
    },
  ];

  for (const fixture of cases) {
    assert.throws(
      () => decodeObserverLifecycleRecords(fixture.stdout, { maximumCaptureBytes: 1024 }),
      fixture.name,
    );
  }
});

test("Docker observer lifecycle decoder rejects inconsistent chronology counts bytes and bounds", () => {
  const readiness = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.100Z",
  };
  const capture = {
    type: "capture",
    observedAt: "2026-11-26T10:00:01.000Z",
    queryName: "example.com.",
    queryType: 1,
  };
  const captureBytes = Buffer.byteLength(JSON.stringify(capture)) + 1;
  const terminal = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:02.000Z",
    terminalCompletedAt: "2026-11-26T10:00:03.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 1,
    encodedOutputBytes: captureBytes,
  };
  const line = (record: unknown) => JSON.stringify(record) + "\n";
  const stream = (ready: unknown, captured: unknown, done: unknown) =>
    Buffer.from(line(ready) + line(captured) + line(done));
  const limits = {
    maximumDurationMs: 60_000,
    maximumCapturedRecords: 2,
    maximumEncodedOutputBytes: captureBytes + 100,
  };
  const cases = [
    {
      name: "invalid readiness timestamp",
      stdout: stream({ ...readiness, readyAt: "not-a-date" }, capture, terminal),
      limits,
    },
    {
      name: "invalid terminal timestamp",
      stdout: stream(readiness, capture, { ...terminal, captureStoppedAt: "not-a-date" }),
      limits,
    },
    {
      name: "readiness after start",
      stdout: stream({ ...readiness, readyAt: "2026-11-26T10:00:00.001Z" }, capture, terminal),
      limits,
    },
    {
      name: "deadline mismatch",
      stdout: stream(readiness, capture, {
        ...terminal,
        captureDeadlineAt: "2026-11-26T10:00:59.999Z",
      }),
      limits,
    },
    {
      name: "stop before start",
      stdout: stream(readiness, capture, {
        ...terminal,
        captureStoppedAt: "2026-11-26T09:59:59.999Z",
      }),
      limits,
    },
    {
      name: "stop after deadline",
      stdout: stream(readiness, capture, {
        ...terminal,
        captureStoppedAt: "2026-11-26T10:01:00.001Z",
      }),
      limits,
    },
    {
      name: "terminal before stop",
      stdout: stream(readiness, capture, {
        ...terminal,
        terminalCompletedAt: "2026-11-26T10:00:01.999Z",
      }),
      limits,
    },
    {
      name: "start outcome after readiness",
      stdout: stream(readiness, capture, { ...terminal, startOutcome: "failed" }),
      limits,
    },
    {
      name: "capture before start",
      stdout: stream(
        readiness,
        { ...capture, observedAt: "2026-11-26T09:59:59.999Z" },
        {
          ...terminal,
          encodedOutputBytes: Buffer.byteLength(
            line({ ...capture, observedAt: "2026-11-26T09:59:59.999Z" }),
          ),
        },
      ),
      limits,
    },
    {
      name: "capture after stop",
      stdout: stream(
        readiness,
        { ...capture, observedAt: "2026-11-26T10:00:02.001Z" },
        {
          ...terminal,
          encodedOutputBytes: Buffer.byteLength(
            line({ ...capture, observedAt: "2026-11-26T10:00:02.001Z" }),
          ),
        },
      ),
      limits,
    },
    {
      name: "record count mismatch",
      stdout: stream(readiness, capture, { ...terminal, capturedRecordCount: 0 }),
      limits,
    },
    {
      name: "record count above maximum",
      stdout: stream(readiness, capture, { ...terminal, capturedRecordCount: 3 }),
      limits,
    },
    {
      name: "encoded bytes mismatch",
      stdout: stream(readiness, capture, { ...terminal, encodedOutputBytes: captureBytes + 1 }),
      limits,
    },
    {
      name: "encoded bytes above maximum",
      stdout: stream(readiness, capture, { ...terminal, encodedOutputBytes: captureBytes + 101 }),
      limits,
    },
    {
      name: "missing duration bound",
      stdout: stream(readiness, capture, {
        ...terminal,
        captureStoppedAt: terminal.captureDeadlineAt,
        terminalCompletedAt: "2026-11-26T10:01:00.001Z",
      }),
      limits,
    },
    {
      name: "spurious record count bound",
      stdout: stream(readiness, capture, { ...terminal, boundsReached: ["record_count"] }),
      limits,
    },
    {
      name: "missing record count bound",
      stdout: stream(readiness, capture, { ...terminal, capturedRecordCount: 1 }),
      limits: { ...limits, maximumCapturedRecords: 1 },
    },
    {
      name: "spurious encoded output bound",
      stdout: stream(readiness, capture, { ...terminal, boundsReached: ["encoded_output"] }),
      limits,
    },
    {
      name: "missing encoded output bound",
      stdout: stream(readiness, capture, terminal),
      limits: { ...limits, maximumEncodedOutputBytes: captureBytes },
    },
  ];

  for (const fixture of cases) {
    assert.throws(
      () =>
        decodeObserverLifecycleRecords(fixture.stdout, {
          maximumCaptureBytes: fixture.limits.maximumEncodedOutputBytes,
          maximumDurationMs: fixture.limits.maximumDurationMs,
          maximumCapturedRecords: fixture.limits.maximumCapturedRecords,
          maximumEncodedOutputBytes: fixture.limits.maximumEncodedOutputBytes,
        }),
      fixture.name,
    );
  }
});

const inertActiveAttach = (): ActiveObserverAttach => ({
  readiness: new Promise<Buffer>(() => {}),
  completion: new Promise<Buffer>(() => {}),
  abort: () => {},
});

test("Docker observer creation establishes attach before container start", async () => {
  const calls: string[] = [];
  let establishAttach!: () => void;
  const attached = new Promise<void>((resolve) => {
    establishAttach = resolve;
  });
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    await attached;
    calls.push("attached");
    return inertActiveAttach();
  };
  const orderedEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      return { Id: OBSERVER_ID };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: orderedEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };

  const creating = runtime.createObserver(observerContext(), target, new AbortController().signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.slice(-2), ["create", "attach"]);
  assert.equal(calls.includes("start"), false);
  establishAttach();
  await creating;
  assert.deepEqual(calls.slice(-4), ["create", "attach", "attached", "start"]);
});

test("Docker observer creation fails closed when attach establishment fails", async () => {
  const calls: string[] = [];
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    throw new Error("attach establishment failed");
  };
  const failingEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      return { Id: OBSERVER_ID };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: failingEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };

  await assert.rejects(
    runtime.createObserver(observerContext(), target, new AbortController().signal),
    /attach establishment failed/,
  );
  assert.deepEqual(calls.slice(-2), ["create", "attach"]);
  assert.equal(calls.includes("start"), false);
});

test("Docker observer creation does not start after cancellation during attach establishment", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const attach: DockerObserverAttach = async (containerId, _bounds, signal) => {
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        return reject(signal.reason);
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return inertActiveAttach();
  };
  const cancellingEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      return { Id: OBSERVER_ID };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: cancellingEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };

  const creating = runtime.createObserver(observerContext(), target, controller.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.slice(-2), ["create", "attach"]);
  assert.equal(calls.includes("start"), false);
  controller.abort(new Error("attach cancelled"));
  await assert.rejects(creating, /attach cancelled/);
  assert.equal(calls.includes("start"), false);
});

test("Docker observer creation fails closed when observer disappears after attach", async () => {
  const calls: string[] = [];
  let aborted = 0;
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    return {
      ...inertActiveAttach(),
      abort: () => {
        aborted += 1;
      },
    };
  };
  const disappearingEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      return { Id: OBSERVER_ID };
    }
    if (method === "GET" && path === "/containers/" + OBSERVER_ID + "/json") {
      calls.push("revalidate");
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: disappearingEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  await assert.rejects(
    runtime.createObserver(observerContext(), target, new AbortController().signal),
    /disappeared|not found/,
  );
  assert.deepEqual(calls.slice(-3), ["create", "attach", "revalidate"]);
  assert.equal(calls.includes("start"), false);
  assert.equal(aborted, 1);
});

test("Docker observer creation fails closed when ownership changes after attach", async () => {
  const calls: string[] = [];
  let aborted = 0;
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    return {
      ...inertActiveAttach(),
      abort: () => {
        aborted += 1;
      },
    };
  };
  const foreignEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      return { Id: OBSERVER_ID };
    }
    if (method === "GET" && path === "/containers/" + OBSERVER_ID + "/json") {
      calls.push("revalidate");
      return {
        Id: OBSERVER_ID,
        Created: "2026-11-25T10:00:02.000Z",
        Config: {
          Image: IMAGE_REFERENCE,
          Labels: {
            "org.openclaw.enterprise.managed": "true",
            "org.openclaw.enterprise.compute-driver": "docker",
            "org.openclaw.enterprise.namespace-id": "foreign-namespace",
            "org.openclaw.enterprise.agent-id": "agent-observer",
            "org.openclaw.enterprise.revision-id": "revision-observer",
            "org.openclaw.enterprise.role": "observer",
            "org.openclaw.enterprise.observer-backend": "docker-observer-container-v1",
            "org.openclaw.enterprise.observer-target-role": "agent",
            "org.openclaw.enterprise.observer-invocation-id": "observer-work",
            "org.openclaw.enterprise.observer-expires-at": "2026-11-25T10:01:06.000Z",
            "org.openclaw.enterprise.observer-target-identity": TARGET_ID,
          },
        },
        HostConfig: { NetworkMode: "container:" + TARGET_ID },
      };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: foreignEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  await assert.rejects(
    runtime.createObserver(observerContext(), target, new AbortController().signal),
    /ownership/,
  );
  assert.deepEqual(calls.slice(-3), ["create", "attach", "revalidate"]);
  assert.equal(calls.includes("start"), false);
  assert.equal(aborted, 1);
});

test("Docker observer active attach cancellation terminates the stream without evidence", async () => {
  const calls: string[] = [];
  let rejectCompletion!: (reason: unknown) => void;
  const completion = new Promise<Buffer>((_resolve, reject) => {
    rejectCompletion = reject;
  });
  const active: ActiveObserverAttach = {
    readiness: new Promise<Buffer>(() => {}),
    completion,
    abort: (reason) => {
      calls.push("abort");
      rejectCompletion(reason);
    },
  };
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    return active;
  };
  const activeEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      return { Id: OBSERVER_ID };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: activeEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };

  await runtime.createObserver(observerContext(), target, new AbortController().signal);
  assert.deepEqual(calls.slice(-3), ["create", "attach", "start"]);

  const reason = new Error("active attach cancelled");
  const evidence = runtime.abortActiveAttach(OBSERVER_ID, reason);
  assert.equal(evidence, undefined);
  await assert.rejects(completion, /active attach cancelled/);
  assert.equal(calls.at(-1), "abort");
});

test("Docker observer active attach fails closed when observer disappears", async () => {
  const calls: string[] = [];
  let rejectCompletion!: (reason: unknown) => void;
  const completion = new Promise<Buffer>((_resolve, reject) => {
    rejectCompletion = reject;
  });
  const active: ActiveObserverAttach = {
    readiness: new Promise<Buffer>(() => {}),
    completion,
    abort: (reason) => {
      calls.push("abort");
      rejectCompletion(reason);
    },
  };
  let created = false;
  let postStartInspects = 0;
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    return active;
  };
  const disappearingEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      calls.push("create");
      created = true;
      return { Id: OBSERVER_ID };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    if (method === "GET" && path === "/containers/" + OBSERVER_ID + "/json" && created) {
      if (calls.includes("start") && postStartInspects++ > 0) {
        calls.push("disappeared");
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      }
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: disappearingEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };

  await runtime.createObserver(observerContext(), target, new AbortController().signal);
  assert.equal(
    await runtime.revalidateActiveAttach(
      OBSERVER_ID,
      observerContext(),
      target,
      new AbortController().signal,
    ),
    undefined,
  );
  await assert.rejects(completion, /disappeared|not found/);
  assert.equal(calls.at(-1), "abort");
});

test("Docker observer active attach fails closed when observer ownership changes", async () => {
  const calls: string[] = [];
  let rejectCompletion!: (reason: unknown) => void;
  const completion = new Promise<Buffer>((_resolve, reject) => {
    rejectCompletion = reject;
  });
  const active: ActiveObserverAttach = {
    readiness: new Promise<Buffer>(() => {}),
    completion,
    abort: (reason) => {
      calls.push("abort");
      rejectCompletion(reason);
    },
  };
  let postStartInspects = 0;
  const attach = async (
    containerId: string,
    _bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    assert.equal(containerId, OBSERVER_ID);
    calls.push("attach");
    return active;
  };
  const ownershipEngine: DockerObserverEngine = async (method, path, body, expected) => {
    if (method === "POST" && path === "/containers/create") {
      return { Id: OBSERVER_ID };
    }
    if (method === "POST" && path === "/containers/" + OBSERVER_ID + "/start") {
      calls.push("start");
      return "";
    }
    if (
      method === "GET" &&
      path === "/containers/" + OBSERVER_ID + "/json" &&
      calls.includes("start") &&
      postStartInspects++ > 0
    ) {
      calls.push("foreign");
      return {
        Id: OBSERVER_ID,
        Created: "2026-11-25T10:00:02.000Z",
        Config: {
          Image: IMAGE_REFERENCE,
          Labels: {
            "org.openclaw.enterprise.managed": "true",
            "org.openclaw.enterprise.compute-driver": "docker",
            "org.openclaw.enterprise.namespace-id": "foreign-namespace",
            "org.openclaw.enterprise.agent-id": "agent-observer",
            "org.openclaw.enterprise.revision-id": "revision-observer",
            "org.openclaw.enterprise.role": "observer",
            "org.openclaw.enterprise.observer-backend": "docker-observer-container-v1",
            "org.openclaw.enterprise.observer-target-role": "agent",
            "org.openclaw.enterprise.observer-invocation-id": "observer-work",
            "org.openclaw.enterprise.observer-expires-at": "2026-11-25T10:01:06.000Z",
            "org.openclaw.enterprise.observer-target-identity": TARGET_ID,
          },
        },
        HostConfig: { NetworkMode: "container:" + TARGET_ID },
      };
    }
    return engine(method, path, body, expected);
  };
  const runtime = new DockerObserverRuntime({
    engine: ownershipEngine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };

  await runtime.createObserver(observerContext(), target, new AbortController().signal);
  await assert.rejects(
    runtime.revalidateActiveAttach(
      OBSERVER_ID,
      observerContext(),
      target,
      new AbortController().signal,
    ),
    /ownership/,
  );
  await assert.rejects(completion, /ownership/);
  assert.equal(calls.at(-1), "abort");
});

test("Docker observer awaitReadiness returns only validated readiness evidence", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:02.100Z",
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  let resolveCompletion!: (value: Buffer) => void;
  const completion = new Promise<Buffer>((resolve) => {
    resolveCompletion = resolve;
  });
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(frame(1, readinessStdout)),
    completion,
    abort: () => assert.fail("successful readiness must not abort attach"),
  };
  const attach = async () => active;
  const runtime = new DockerObserverRuntime({
    engine,
    attach,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);

  const readiness = await runtime.awaitReadiness(
    context,
    target,
    observer,
    new AbortController().signal,
  );
  assert.deepEqual(readiness, {
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:02.100Z",
  });
  assert.equal(completion, active.completion);
  void resolveCompletion;
});

test("Docker observer awaitReadiness rejects a mismatched filter identity and aborts the attach", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "foreign-filter",
    readyAt: "2026-11-25T10:00:02.100Z",
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(readinessStdout.length, 4);
  let aborted = false;
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(Buffer.concat([header, readinessStdout])),
    completion: new Promise<Buffer>(() => {}),
    abort: () => {
      aborted = true;
    },
  };
  const runtime = new DockerObserverRuntime({
    engine,
    attach: async () => active,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);
  await assert.rejects(
    runtime.awaitReadiness(context, target, observer, new AbortController().signal),
    /different filter/,
  );
  assert.equal(aborted, true);
});

test("Docker observer awaitReadiness rejects a mismatched target identity and aborts the attach", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: "f".repeat(64),
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:02.100Z",
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(readinessStdout.length, 4);
  let aborted = false;
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(Buffer.concat([header, readinessStdout])),
    completion: new Promise<Buffer>(() => {}),
    abort: () => {
      aborted = true;
    },
  };
  const runtime = new DockerObserverRuntime({
    engine,
    attach: async () => active,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);
  await assert.rejects(
    runtime.awaitReadiness(context, target, observer, new AbortController().signal),
    /different target/,
  );
  assert.equal(aborted, true);
});

test("Docker observer awaitReadiness rejects a mismatched interface and aborts the attach", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth1",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:02.100Z",
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(readinessStdout.length, 4);
  let aborted = false;
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(Buffer.concat([header, readinessStdout])),
    completion: new Promise<Buffer>(() => {}),
    abort: () => {
      aborted = true;
    },
  };
  const runtime = new DockerObserverRuntime({
    engine,
    attach: async () => active,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);
  await assert.rejects(
    runtime.awaitReadiness(context, target, observer, new AbortController().signal),
    /different interface/,
  );
  assert.equal(aborted, true);
});

test("Docker observer observe returns only validated terminal evidence from the complete attach stream", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:01.900Z",
  };
  const terminalRecord = {
    type: "terminal",
    startedAt: "2026-11-25T10:00:02.000Z",
    captureDeadlineAt: "2026-11-25T10:01:02.000Z",
    captureStoppedAt: "2026-11-25T10:00:03.000Z",
    terminalCompletedAt: "2026-11-25T10:00:03.100Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };

  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const lifecycleStdout = Buffer.from(
    JSON.stringify(readinessRecord) + "\n" + JSON.stringify(terminalRecord) + "\n",
  );
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(frame(1, readinessStdout)),
    completion: Promise.resolve(frame(1, lifecycleStdout)),
    abort: () => assert.fail("successful observation must not abort attach"),
  };
  const runtime = new DockerObserverRuntime({
    engine,
    attach: async () => active,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);
  const readiness = await runtime.awaitReadiness(
    context,
    target,
    observer,
    new AbortController().signal,
  );
  const observation = await runtime.observe(
    context,
    target,
    observer,
    readiness,
    new AbortController().signal,
  );
  assert.deepEqual(observation, {
    captures: [],
    captureBytes: Buffer.alloc(0),
    terminal: {
      startedAt: "2026-11-25T10:00:02.000Z",
      captureDeadlineAt: "2026-11-25T10:01:02.000Z",
      captureStoppedAt: "2026-11-25T10:00:03.000Z",
      terminalCompletedAt: "2026-11-25T10:00:03.100Z",
      startOutcome: "succeeded",
      stopOutcome: "succeeded",
      boundsReached: [],
      capturedRecordCount: 0,
      encodedOutputBytes: 0,
    },
  });
});

test("Docker observer observe rejects lifecycle readiness that differs from accepted readiness and aborts the attach", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:01.900Z",
  };
  const terminalRecord = {
    type: "terminal",
    startedAt: "2026-11-25T10:00:02.000Z",
    captureDeadlineAt: "2026-11-25T10:01:02.000Z",
    captureStoppedAt: "2026-11-25T10:00:03.000Z",
    terminalCompletedAt: "2026-11-25T10:00:03.100Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };

  const mismatchedReadiness = { ...readinessRecord, filterIdentity: "foreign-filter" };
  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const lifecycleStdout = Buffer.from(
    JSON.stringify(mismatchedReadiness) + "\n" + JSON.stringify(terminalRecord) + "\n",
  );
  let aborted = false;
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(frame(1, readinessStdout)),
    completion: Promise.resolve(frame(1, lifecycleStdout)),
    abort: () => {
      aborted = true;
    },
  };
  const runtime = new DockerObserverRuntime({
    engine,
    attach: async () => active,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);
  const readiness = await runtime.awaitReadiness(
    context,
    target,
    observer,
    new AbortController().signal,
  );
  await assert.rejects(
    runtime.observe(context, target, observer, readiness, new AbortController().signal),
    /does not match accepted readiness/,
  );
  assert.equal(aborted, true);
});

test("Docker observer observe rejects lifecycle stderr and aborts the attach", async () => {
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-25T10:00:02.100Z",
  };
  const terminalRecord = {
    type: "terminal",
    startedAt: "2026-11-25T10:00:02.000Z",
    captureDeadlineAt: "2026-11-25T10:01:02.000Z",
    captureStoppedAt: "2026-11-25T10:00:03.000Z",
    terminalCompletedAt: "2026-11-25T10:00:03.100Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };

  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessStdout = Buffer.from(JSON.stringify(readinessRecord) + "\n");
  const lifecycleStdout = Buffer.from(
    JSON.stringify(readinessRecord) + "\n" + JSON.stringify(terminalRecord) + "\n",
  );
  let aborted = false;
  const active: ActiveObserverAttach = {
    readiness: Promise.resolve(frame(1, readinessStdout)),
    completion: Promise.resolve(
      Buffer.concat([frame(1, lifecycleStdout), frame(2, Buffer.from("diagnostic\n"))]),
    ),
    abort: () => {
      aborted = true;
    },
  };
  const runtime = new DockerObserverRuntime({
    engine,
    attach: async () => active,
    targetContainerName: () => "expected-target",
    namespaceNetworkName: () => "expected-network",
    now: () => new Date("2026-11-25T10:00:01.000Z"),
  });
  const context = observerContext();
  const target = {
    targetContainerId: TARGET_ID,
    namespaceNetworkId: NETWORK_ID,
    targetIdentity: TARGET_ID,
    observedAt: "2026-11-25T10:00:00.000Z",
  };
  const observer = await runtime.createObserver(context, target, new AbortController().signal);
  const readiness = await runtime.awaitReadiness(
    context,
    target,
    observer,
    new AbortController().signal,
  );
  await assert.rejects(
    runtime.observe(context, target, observer, readiness, new AbortController().signal),
    /lifecycle produced stderr/,
  );
  assert.equal(aborted, true);
});

test("Docker observer lifecycle decoder rejects capture query type above uint16", () => {
  const readiness = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const capture = {
    type: "capture",
    observedAt: "2026-11-26T10:00:01.000Z",
    queryName: "example.com.",
    queryType: 65536,
  };
  const line = (record: unknown) => JSON.stringify(record) + "\n";
  const terminal = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 1,
    encodedOutputBytes: Buffer.byteLength(line(capture)),
  };
  assert.throws(
    () =>
      decodeObserverLifecycleRecords(
        Buffer.from(line(readiness) + line(capture) + line(terminal)),
        { maximumCaptureBytes: 1024 },
      ),
    { name: "Error", message: "Docker observer queryType exceeds uint16." },
  );
});

test("Docker observer production attach accepts an HTTP 101 upgrade and preserves the complete stream", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-"));
  const socketPath = join(directory, "docker.sock");
  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const terminalRecord = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };

  const readinessFrame = frame(1, Buffer.from(JSON.stringify(readinessRecord) + "\n"));
  const terminalFrame = frame(1, Buffer.from(JSON.stringify(terminalRecord) + "\n"));
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    assert.equal(
      request.url,
      "/containers/" + OBSERVER_ID + "/attach?stream=true&stdin=false&stdout=true&stderr=true",
    );
    assert.equal(request.headers.connection?.toLowerCase(), "upgrade");
    assert.equal(request.headers.upgrade?.toLowerCase(), "tcp");
    assert.equal(head.length, 0);
    socket.write(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        readinessFrame,
      ]),
    );
    setImmediate(() => socket.end(terminalFrame));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    assert.deepEqual(await active.readiness, readinessFrame);
    assert.deepEqual(await active.completion, Buffer.concat([readinessFrame, terminalFrame]));
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach accepts the qualified Podman HTTP 101 upgrade and preserves the multiplexed stream", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-podman-"));
  const socketPath = join(directory, "docker.sock");
  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const terminalRecord = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };

  const readinessFrame = frame(1, Buffer.from(JSON.stringify(readinessRecord) + "\n"));
  const terminalFrame = frame(1, Buffer.from(JSON.stringify(terminalRecord) + "\n"));
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    assert.equal(
      request.url,
      "/containers/" + OBSERVER_ID + "/attach?stream=true&stdin=false&stdout=true&stderr=true",
    );
    assert.equal(request.headers.connection?.toLowerCase(), "upgrade");
    assert.equal(request.headers.upgrade?.toLowerCase(), "tcp");
    assert.equal(head.length, 0);
    socket.write(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: application/vnd.docker.raw-stream\r\nContent-Type: tcp\r\n\r\n",
        ),
        readinessFrame,
      ]),
    );
    setImmediate(() => socket.end(terminalFrame));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    assert.deepEqual(await active.readiness, readinessFrame);
    assert.deepEqual(await active.completion, Buffer.concat([readinessFrame, terminalFrame]));
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach preserves stderr before readiness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-stderr-"));
  const socketPath = join(directory, "docker.sock");
  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const terminalRecord = {
    type: "terminal",
    startedAt: "2026-11-26T10:00:00.000Z",
    captureDeadlineAt: "2026-11-26T10:01:00.000Z",
    captureStoppedAt: "2026-11-26T10:00:01.000Z",
    terminalCompletedAt: "2026-11-26T10:00:02.000Z",
    startOutcome: "succeeded",
    stopOutcome: "succeeded",
    boundsReached: [],
    capturedRecordCount: 0,
    encodedOutputBytes: 0,
  };

  const stderrFrame = frame(2, Buffer.from("diagnostic\n"));
  const readinessFrame = frame(1, Buffer.from(JSON.stringify(readinessRecord) + "\n"));
  const terminalFrame = frame(1, Buffer.from(JSON.stringify(terminalRecord) + "\n"));
  const readinessPrefix = Buffer.concat([stderrFrame, readinessFrame]);
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.write(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        readinessPrefix,
      ]),
    );
    setImmediate(() => socket.end(terminalFrame));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    assert.deepEqual(await active.readiness, readinessPrefix);
    assert.deepEqual(await active.completion, Buffer.concat([readinessPrefix, terminalFrame]));
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach cancellation after HTTP 101 rejects pending evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-cancel-"));
  const socketPath = join(directory, "docker.sock");
  let upgradedSocket: import("node:stream").Duplex | undefined;
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    upgradedSocket = socket;
    socket.write(
      "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const controller = new AbortController();
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      controller.signal,
    );
    const reason = new Error("production attach cancelled");
    controller.abort(reason);
    await assert.rejects(active.readiness, /production attach cancelled/);
    await assert.rejects(active.completion, /production attach cancelled/);
  } finally {
    upgradedSocket?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach explicit abort after readiness rejects completion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-abort-"));
  const socketPath = join(directory, "docker.sock");
  let upgradedSocket: import("node:stream").Duplex | undefined;
  const frame = (stream: number, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const readinessRecord = {
    type: "readiness",
    targetContainerId: TARGET_ID,
    interfaceName: "eth0",
    filterIdentity: "dns-filter-v1",
    readyAt: "2026-11-26T10:00:00.000Z",
  };
  const readinessFrame = frame(1, Buffer.from(JSON.stringify(readinessRecord) + "\n"));
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    upgradedSocket = socket;
    socket.write(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        readinessFrame,
      ]),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    assert.deepEqual(await active.readiness, readinessFrame);
    const reason = new Error("production attach explicitly aborted");
    active.abort(reason);
    assert.deepEqual(await active.readiness, readinessFrame);
    await assert.rejects(active.completion, /production attach explicitly aborted/);
  } finally {
    upgradedSocket?.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach rejects truncated framing at EOF", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-truncated-"));
  const socketPath = join(directory, "docker.sock");
  const truncatedHeader = Buffer.from([1, 0, 0, 0, 0, 0, 0]);
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        truncatedHeader,
      ]),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    await assert.rejects(active.readiness, /frame header is truncated/);
    await assert.rejects(active.completion, /frame header is truncated/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach rejects truncated payload at EOF", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-payload-"));
  const socketPath = join(directory, "docker.sock");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(4, 4);
  const truncatedFrame = Buffer.concat([header, Buffer.from("abc")]);
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        truncatedFrame,
      ]),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    await assert.rejects(active.readiness, /frame payload is truncated/);
    await assert.rejects(active.completion, /frame payload is truncated/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach rejects stdout overflow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-stdout-"));
  const socketPath = join(directory, "docker.sock");
  const payload = Buffer.from("12345");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  const frame = Buffer.concat([header, payload]);
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        frame,
      ]),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 4, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    await assert.rejects(active.readiness, /stdout exceeded its byte limit/);
    await assert.rejects(active.completion, /stdout exceeded its byte limit/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach rejects stderr overflow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-stderr-overflow-"));
  const socketPath = join(directory, "docker.sock");
  const payload = Buffer.from("12345");
  const header = Buffer.alloc(8);
  header[0] = 2;
  header.writeUInt32BE(payload.length, 4);
  const frame = Buffer.concat([header, payload]);
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        frame,
      ]),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4 },
      new AbortController().signal,
    );
    await assert.rejects(active.readiness, /stderr exceeded its byte limit/);
    await assert.rejects(active.completion, /stderr exceeded its byte limit/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach rejects raw stream overflow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-raw-overflow-"));
  const socketPath = join(directory, "docker.sock");
  const frame = Buffer.alloc(8);
  frame[0] = 1;
  frame.writeUInt32BE(0, 4);
  const raw = Buffer.concat(Array.from({ length: 1027 }, () => frame));
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(
      Buffer.concat([
        Buffer.from(
          "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
        ),
        raw,
      ]),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 1, maximumStderrBytes: 1 },
      new AbortController().signal,
    );
    await assert.rejects(active.readiness, /raw byte limit/);
    await assert.rejects(active.completion, /raw byte limit/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("Docker observer production attach rejects clean EOF before readiness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-observer-attach-no-readiness-"));
  const socketPath = join(directory, "docker.sock");
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end(
      "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const attach = createDockerObserverAttach(socketPath);
    const active = await attach(
      OBSERVER_ID,
      { maximumStdoutBytes: 108192, maximumStderrBytes: 4096 },
      new AbortController().signal,
    );
    await assert.rejects(active.readiness, /ended before readiness/);
    await assert.rejects(active.completion, /ended before readiness/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});
