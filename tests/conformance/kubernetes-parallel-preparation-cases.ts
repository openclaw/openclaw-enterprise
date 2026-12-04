import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  currentComputeAbortSignal,
  withComputeAbortSignal,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { routedGatewayConfiguration } from "../helpers/kubernetes-routed-options.ts";
import type { DedicatedDeployFixture } from "./kubernetes-dedicated-deploy-fixture.ts";

type FixtureFactory = (options?: Record<string, unknown>) => DedicatedDeployFixture;

type ApiRecord = {
  readonly group: string;
  readonly method: string;
  readonly op: "read" | "write" | "list" | "other";
  readonly kind: string;
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly inFlightAtStart: number;
};

type InstrumentationOptions = {
  readonly delayMs: number;
  readonly ignoreAbortFor?: (record: Pick<ApiRecord, "method" | "kind" | "name">) => boolean;
  readonly beforeCall?: (record: Pick<ApiRecord, "method" | "kind" | "name">) => Promise<void>;
};

function classifyMethod(method: string): Pick<ApiRecord, "op" | "kind"> {
  if (method === "read") {
    return { op: "read", kind: "Object" };
  }
  if (method === "patch") {
    return { op: "write", kind: "Object" };
  }
  const match = /^(read|patch|create|replace|delete|list)(?:Namespaced)?([A-Z]\w*)$/u.exec(method);
  if (match === null) {
    return { op: "other", kind: "Unknown" };
  }
  const verb = match[1];
  const kind = match[2] ?? "Unknown";
  const op = verb === "read" ? "read" : verb === "list" ? "list" : "write";
  return { op, kind };
}

function extractTarget(
  request: unknown,
  fallbackKind: string,
): { readonly kind: string; readonly name: string } {
  const record =
    typeof request === "object" && request !== null ? (request as Record<string, unknown>) : {};
  const body =
    typeof record.body === "object" && record.body !== null
      ? (record.body as Record<string, unknown>)
      : record;
  const metadata =
    typeof body.metadata === "object" && body.metadata !== null
      ? (body.metadata as Record<string, unknown>)
      : {};
  const kind = typeof body.kind === "string" ? body.kind : fallbackKind;
  const name =
    typeof record.name === "string"
      ? record.name
      : typeof metadata.name === "string"
        ? metadata.name
        : "";
  return { kind, name };
}

function instrumentClients(
  clients: DedicatedDeployFixture["clients"],
  options: InstrumentationOptions,
) {
  const originMs = performance.now();
  const records: ApiRecord[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let callsAfterCutoff = 0;
  let cutoffActive = false;

  for (const [groupName, api] of Object.entries(clients) as Array<
    [string, Record<string, unknown>]
  >) {
    for (const [method, fn] of Object.entries(api)) {
      if (typeof fn !== "function") {
        continue;
      }
      const { op, kind: methodKind } = classifyMethod(method);
      api[method] = async (...args: unknown[]) => {
        if (cutoffActive) {
          callsAfterCutoff += 1;
        }
        const { kind, name } = extractTarget(args[0], methodKind);
        const startMs = performance.now() - originMs;
        inFlight += 1;
        const inFlightAtStart = inFlight;
        if (inFlight > maxInFlight) {
          maxInFlight = inFlight;
        }
        try {
          if (options.delayMs > 0) {
            const signal = options.ignoreAbortFor?.({ method, kind, name })
              ? undefined
              : currentComputeAbortSignal();
            await delay(options.delayMs, undefined, signal === undefined ? undefined : { signal });
          }
          if (options.beforeCall !== undefined) {
            await options.beforeCall({ method, kind, name });
          }
          return await (fn as (...callArgs: unknown[]) => Promise<unknown>).apply(api, args);
        } finally {
          const endMs = performance.now() - originMs;
          inFlight -= 1;
          records.push({
            group: groupName,
            method,
            op,
            kind,
            name,
            startMs,
            endMs,
            inFlightAtStart,
          });
        }
      };
    }
  }

  return {
    records,
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    markCutoff: () => {
      cutoffActive = true;
    },
    callsAfterCutoff: () => callsAfterCutoff,
  };
}

function intervalsOverlap(a: ApiRecord, b: ApiRecord): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/**
 * Proves that independent pre-Deployment manifests reconcile concurrently (overlapping
 * API calls across resource kinds) while Deployments still wait for every prerequisite
 * manifest wave to complete first. Wall-time ratios are reported as diagnostics only.
 */
export async function checkParallelManifestReconciliation(
  createFixture: FixtureFactory,
  t: TestContext,
) {
  const perRequestDelayMs = 25;
  const fixture = createFixture({ statusProxy: true });
  const trace = instrumentClients(fixture.clients, { delayMs: perRequestDelayMs });

  const startedAt = performance.now();
  const readiness = await fixture.prepare();
  const elapsedMs = performance.now() - startedAt;

  assert.equal(readiness.ready, false);
  assert.equal(trace.inFlight(), 0);

  const totalRequests = trace.records.length;
  const serialLowerBoundMs = totalRequests * perRequestDelayMs;
  const overallSpeedup = serialLowerBoundMs / elapsedMs;

  // Deployments must wait for all prerequisite manifests in prior waves to finish first.
  const deploymentWrites = trace.records.filter(
    (entry) => entry.op === "write" && entry.kind === "Deployment",
  );
  assert.equal(deploymentWrites.length, 2, "expected both gateway and agent Deployment patches");
  const gatewayDeploymentWrite = deploymentWrites.find(
    (entry) => entry.name === fixture.gatewayName,
  );
  const agentDeploymentWrite = deploymentWrites.find((entry) => entry.name === fixture.agentName);
  assert.ok(gatewayDeploymentWrite !== undefined);
  assert.ok(agentDeploymentWrite !== undefined);

  const reconciliationRequests = trace.records.filter(
    (entry) => entry.endMs <= agentDeploymentWrite.endMs + 0.5,
  ).length;
  const reconciliationSerialMs = reconciliationRequests * perRequestDelayMs;
  const reconciliationElapsedMs = agentDeploymentWrite.endMs;
  const reconciliationSpeedup = reconciliationSerialMs / reconciliationElapsedMs;
  t.diagnostic(
    `parallel prepareRevision: ${reconciliationRequests} reconcile calls (${totalRequests} total), ` +
      `maxConcurrency=${trace.maxInFlight()}, reconcileSerial=${reconciliationSerialMs.toFixed(0)}ms, ` +
      `reconcileElapsed=${reconciliationElapsedMs.toFixed(0)}ms (${reconciliationSpeedup.toFixed(2)}x), ` +
      `fullPass=${elapsedMs.toFixed(0)}ms vs ${serialLowerBoundMs.toFixed(0)}ms (${overallSpeedup.toFixed(2)}x)`,
  );

  // Multiple independent manifests must execute in parallel. Wall-time ratios depend on
  // runner load, so they are reported above as diagnostics and do not gate the case.
  assert.ok(
    trace.maxInFlight() >= 4,
    `expected >= 4 concurrent Kubernetes API calls, observed ${trace.maxInFlight()}`,
  );

  // Confirm genuine time overlap across distinct pre-Deployment manifest kinds.
  const preDeploymentKinds = new Set([
    "ConfigMap",
    "ServiceAccount",
    "PersistentVolumeClaim",
    "NetworkPolicy",
    "Secret",
  ]);
  const preDeploymentWrites = trace.records.filter(
    (entry) => entry.op === "write" && preDeploymentKinds.has(entry.kind),
  );
  const overlappingKindPairs = new Set<string>();
  for (let i = 0; i < preDeploymentWrites.length; i += 1) {
    for (let j = i + 1; j < preDeploymentWrites.length; j += 1) {
      const left = preDeploymentWrites[i]!;
      const right = preDeploymentWrites[j]!;
      if (left.kind !== right.kind && intervalsOverlap(left, right)) {
        const pair = [left.kind, right.kind].sort().join("+");
        overlappingKindPairs.add(pair);
      }
    }
  }
  assert.ok(
    overlappingKindPairs.size >= 3,
    `expected >= 3 overlapping pre-Deployment resource kind pairs, observed: ${[...overlappingKindPairs].join(", ")}`,
  );

  const mustPrecedeGatewayDeployment = trace.records.filter(
    (entry) =>
      entry.op === "write" &&
      (entry.kind === "ConfigMap" ||
        entry.kind === "ServiceAccount" ||
        entry.kind === "PersistentVolumeClaim" ||
        (entry.kind === "NetworkPolicy" && entry.name !== "allow-node-gateway") ||
        entry.kind === "Service" ||
        entry.kind === "HTTPRoute" ||
        (entry.kind === "Secret" && entry.name.startsWith("harness-secrets-"))),
  );
  assert.ok(mustPrecedeGatewayDeployment.length >= 10);
  for (const prerequisite of mustPrecedeGatewayDeployment) {
    assert.ok(
      prerequisite.endMs <= gatewayDeploymentWrite.startMs + 0.5,
      `expected ${prerequisite.kind}/${prerequisite.name} (end=${prerequisite.endMs.toFixed(1)}ms) ` +
        `to finish before Gateway Deployment patch (start=${gatewayDeploymentWrite.startMs.toFixed(1)}ms)`,
    );
  }
  const nodeGatewayPolicyWrite = trace.records.find(
    (entry) =>
      entry.op === "write" && entry.kind === "NetworkPolicy" && entry.name === "allow-node-gateway",
  );
  assert.ok(nodeGatewayPolicyWrite !== undefined);
  assert.ok(
    nodeGatewayPolicyWrite.endMs <= agentDeploymentWrite.startMs + 0.5,
    `expected NetworkPolicy/allow-node-gateway (end=${nodeGatewayPolicyWrite.endMs.toFixed(1)}ms) ` +
      `to finish before Agent Deployment patch (start=${agentDeploymentWrite.startMs.toFixed(1)}ms)`,
  );
}

/**
 * Proves that the per-revision chat HTTPRoute is written only after the chat Service
 * it routes to, even though both run in a concurrent preparation wave. A route written
 * without its Service backend makes the Gateway answer that chat path with errors.
 */
export async function checkChatServiceBeforeChatRoute(createFixture: FixtureFactory) {
  const chatFixture = () => {
    const fixture = createFixture({ statusProxy: true });
    // Publish the routed chat completions endpoint for this revision.
    const routedGateway = routedGatewayConfiguration();
    const gateway = fixture.revision.configuration.gateway as Record<string, unknown>;
    const auth = gateway.auth as Record<string, unknown>;
    fixture.revision.configuration = {
      ...fixture.revision.configuration,
      gateway: {
        ...gateway,
        ...routedGateway,
        auth: {
          ...routedGateway.auth,
          trustedProxy: {
            ...routedGateway.auth.trustedProxy,
            ...(auth.trustedProxy as Record<string, unknown>),
          },
        },
      },
    } as typeof fixture.revision.configuration;
    // Without an available endpoint no chat objects are written and the case proves nothing.
    assert.equal(fixture.driver.getChatCompletionsEndpoint(fixture.revision).status, "available");
    return fixture;
  };
  const chatWrite = (records: readonly ApiRecord[], kind: string) =>
    records.filter(
      (entry) => entry.op === "write" && entry.kind === kind && entry.name.startsWith("chat-"),
    );

  // 1. The chat Service write finishes before the chat HTTPRoute write starts.
  const fixture = chatFixture();
  const trace = instrumentClients(fixture.clients, { delayMs: 25 });
  await fixture.prepare();
  const [serviceWrite] = chatWrite(trace.records, "Service");
  const [routeWrite] = chatWrite(trace.records, "HTTPRoute");
  assert.ok(serviceWrite !== undefined, "expected a chat Service write");
  assert.ok(routeWrite !== undefined, "expected a chat HTTPRoute write");
  assert.ok(
    serviceWrite.endMs <= routeWrite.startMs,
    `expected Service/${serviceWrite.name} (end=${serviceWrite.endMs.toFixed(1)}ms) to finish ` +
      `before HTTPRoute/${routeWrite.name} starts (start=${routeWrite.startMs.toFixed(1)}ms)`,
  );

  // 2. A refused chat Service write fails the pass without publishing a route to a missing backend.
  const refused = chatFixture();
  const forbidden = Object.assign(new Error("forbidden"), { statusCode: 403 });
  const refusedTrace = instrumentClients(refused.clients, {
    delayMs: 25,
    beforeCall: async ({ method, kind, name }) => {
      if (kind === "Service" && name.startsWith("chat-") && method.startsWith("patch")) {
        throw forbidden;
      }
    },
  });
  await assert.rejects(refused.prepare(), (error) => error === forbidden);
  assert.deepEqual(chatWrite(refusedTrace.records, "HTTPRoute"), []);
}

/**
 * Proves that a failure in one parallel wave stage surfaces cleanly with accurate
 * stage diagnostics, cancels/settles siblings before returning, prevents Deployment
 * writes, and leaves zero unhandled rejections.
 */
export async function checkParallelManifestFailureAndCancellation(createFixture: FixtureFactory) {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. Sibling failure: gateway ServiceAccount patch is refused (403) while sibling
    //    manifests are in flight (including a retryable 500 sibling and a slow non-abortable sibling).
    const fixture = createFixture({ statusProxy: true });
    let retriedSiblingAttempts = 0;
    const forbidden = Object.assign(new Error("forbidden"), { statusCode: 403 });
    const trace = instrumentClients(fixture.clients, {
      delayMs: 25,
      // Simulate one sibling that completes without honoring AbortSignal to verify the wave
      // still waits for it to settle before rejecting.
      ignoreAbortFor: ({ kind }) => kind === "PersistentVolumeClaim",
      beforeCall: async ({ method, name }) => {
        if (method === "patchNamespacedServiceAccount" && name === fixture.gatewayName) {
          throw forbidden;
        }
        if (method === "readNamespacedConfigMap" && name.startsWith("plugin-runtime-")) {
          retriedSiblingAttempts += 1;
          throw Object.assign(new Error("transient 500"), { statusCode: 500 });
        }
      },
    });

    const failure = await fixture.prepare().then<never, unknown>(
      () => assert.fail("parallel wave refusal must reject prepareRevision"),
      (error) => error,
    );
    trace.markCutoff();

    assert.equal(failure, forbidden);
    assert.deepEqual(fixture.driver.describePrepareRevisionFailure(failure), {
      code: "KUBERNETES_API_REJECTED",
      stage: "gateway_service_account",
      errorClass: "KubernetesApiError",
      message: "The Kubernetes API rejected revision preparation.",
      status: 403,
    });
    assert.equal(
      trace.inFlight(),
      0,
      "all in-flight wave operations must settle before prepareRevision rejects",
    );
    assert.equal(
      trace.records.some((entry) => entry.op === "write" && entry.kind === "Deployment"),
      false,
      "a failed prerequisite wave must never patch a Deployment",
    );
    // The 500-retrying sibling must stop promptly on sibling cancellation rather than exhausting retries.
    assert.ok(
      retriedSiblingAttempts <= 2,
      `expected cancelled retry sibling to stop early, observed ${retriedSiblingAttempts} attempts`,
    );

    // Wait a tick to ensure no late calls or unhandled rejections escape after rejection.
    await delay(40);
    assert.equal(
      trace.callsAfterCutoff(),
      0,
      "no API calls may start after prepareRevision rejects",
    );
    assert.deepEqual(unhandled, []);

    // 2. Caller cancellation while a parallel wave is in flight surfaces the exact abort reason.
    const cancelFixture = createFixture({ statusProxy: true });
    const owner = new AbortController();
    const cancellation = new Error("caller aborted preparation wave");
    let abortedOnce = false;
    const cancelTrace = instrumentClients(cancelFixture.clients, {
      delayMs: 25,
      beforeCall: async ({ method, name }) => {
        if (!abortedOnce && method === "patchNamespacedConfigMap" && name.startsWith("gateway-")) {
          abortedOnce = true;
          owner.abort(cancellation);
        }
      },
    });
    await assert.rejects(
      withComputeAbortSignal(owner.signal, () => cancelFixture.prepare()),
      (error) => error === cancellation,
    );
    cancelTrace.markCutoff();
    assert.equal(cancelTrace.inFlight(), 0);
    await delay(40);
    assert.equal(cancelTrace.callsAfterCutoff(), 0);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}
