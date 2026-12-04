import assert from "node:assert/strict";
import { DEPLOYMENT_FAILURE_STEPS } from "../../packages/occ/src/deployment-failure-steps.ts";
import { isArray, isRecord, record } from "./egress-observation-values.ts";
import { observeConnectedOperation } from "./egress-connected-failure.ts";
import { summarizeGatewayTurnResult } from "./egress-gateway-turn-observation.ts";
import { createOpenShellKubernetesFixture } from "./openshell-kubernetes-real.mjs";

export function enforcementCapabilities(input) {
  const fresh = input.authorityProfile === "fresh-whole-execution";
  return [
    "http-credential-access",
    ...(fresh
      ? [
          "installation-exchange",
          "response-custody",
          "execution-authority",
          "protected-no-material",
        ]
      : ["http-credential-verified-connector"]),
  ].map((name) => "openshell.supervisor-middleware." + name + ".v1");
}

const gatewayContainer = "gateway";

/** @param {unknown} pod @param {string} agentId */
function ownsGateway(pod, agentId) {
  assert.ok(pod != null, "expected Gateway Pod");
  const labels = record(record(record(pod).metadata).labels);
  return (
    labels["openclaw.dev/agent"] === agentId && labels["openclaw.dev/workload-role"] === "gateway"
  );
}

/** @param {unknown} pod @param {string} revisionId */
function matchesGatewayRevision(pod, revisionId) {
  const labels = record(record(record(pod).metadata).labels);
  return labels["openclaw.dev/revision"] === revisionId;
}

/** @param {unknown} containers */
function findGatewayContainer(containers) {
  if (containers == null) {
    return undefined;
  }
  assert.ok(isArray(containers), "expected Gateway container list");
  const gateway = containers.find((entry) => {
    assert.ok(entry != null, "expected Gateway container entry");
    return record(entry).name === gatewayContainer;
  });
  return record(gateway);
}

/** @param {unknown} pod @param {string} image */
function gatewayImageMatches(pod, image) {
  return findGatewayContainer(record(record(pod).spec).containers)?.image === image;
}

/** @param {unknown} pod */
function gatewayRunningAndReady(pod) {
  const status = record(record(pod).status);
  const container = findGatewayContainer(status.containerStatuses);
  if (
    status.phase !== "Running" ||
    record(container?.state).running == null ||
    container?.ready !== true ||
    status.conditions == null
  ) {
    return false;
  }
  assert.ok(isArray(status.conditions), "expected Pod conditions");
  return status.conditions.some((entry) => {
    assert.ok(entry != null, "expected Pod condition");
    const condition = record(entry);
    return condition.type === "Ready" && condition.status === "True";
  });
}

const deploymentStatuses = new Set(["queued", "running", "succeeded", "failed"]);
const deploymentProgressCodes = new Set([
  "RECONCILIATION_PENDING",
  "REVISION_INCOMPLETE",
  "REVISION_FINALIZATION_INCOMPLETE",
  "ACTIVE_REVISION_RECOVERY",
  "WORKSPACE_NODE_PENDING",
  "AGENT_GATEWAY_UNAVAILABLE",
  "SANDBOX_GATEWAY_UNAVAILABLE",
]);

/**
 * @param {<Result>(label: string, read: () => Promise<Result | undefined>, timeoutMs: number) => Promise<Result>} waitFor
 * @param {{ api: (method: string, path: string) => Promise<unknown>, checkpoint: (phase: string, details: Record<string, unknown>) => Promise<unknown> }} evidence
 * @param {{ agentPath: string, deploymentPath: string, revisionId: string }} selection
 * @returns {Promise<unknown>}
 */
export async function waitForProtectedAgentActivation(
  waitFor,
  { api, checkpoint },
  { agentPath, deploymentPath, revisionId },
) {
  /** @type {{ status: string, progressCode: string | null, activeRevisionMatches: boolean | null, errorCode?: string } | null} */
  let last = null;
  let outcome = "timeout";
  /** @type {"deployment" | "agent" | null} */
  let reading = null;
  /** @type {string | undefined} */
  let lastPending;
  let pendingCheckpoints = 0;
  try {
    return await waitFor(
      "protected Agent activation with genuine installed evidence",
      async () => {
        reading = "deployment";
        const response = await api("GET", deploymentPath);
        assert.ok(response != null, "expected deployment response");
        const deployment = record(response);
        const rawStatus = deployment.status;
        const status =
          typeof rawStatus === "string" && deploymentStatuses.has(rawStatus)
            ? rawStatus
            : "unknown";
        const progressCode = record(record(deployment.progress).lastAttempt).code;
        last = {
          status,
          progressCode:
            typeof progressCode === "string" && deploymentProgressCodes.has(progressCode)
              ? progressCode
              : null,
          activeRevisionMatches: null,
        };
        if (status === "failed") {
          reading = null;
          outcome = "failed";
          const code = record(deployment.error).code;
          last.errorCode =
            typeof code === "string" && Object.hasOwn(DEPLOYMENT_FAILURE_STEPS, code)
              ? code
              : "UNKNOWN";
          assert.fail("The protected Agent deployment failed; inspect the safe checkpoint");
        }
        reading = "agent";
        const current = await api("GET", agentPath);
        assert.ok(current != null, "expected Agent response");
        last.activeRevisionMatches = record(current).activeRevisionId === revisionId;
        reading = null;
        // The worker publishes the active pointer before finishing activation.
        if (status === "succeeded" && last.activeRevisionMatches) {
          return current;
        }
        // Record the first observation and changes, with a cap even if the pointer
        // oscillates. The failure checkpoint always retains the last observation.
        const pending = JSON.stringify(last);
        if (pendingCheckpoints < 6 && pending !== lastPending) {
          pendingCheckpoints += 1;
          lastPending = pending;
          await checkpoint("activation-pending", { last }).catch(() => {});
        }
        return undefined;
      },
      12 * 60_000,
    );
  } catch (error) {
    await checkpoint("activation-failed", {
      outcome: reading === null ? outcome : "read-error",
      ...(reading !== null && { reading }),
      last,
    }).catch(() => {});
    throw error;
  }
}

/** @typedef {{ metadata: { uid: string, name: string }, spec: { containers: unknown[] } }} InstalledGateway */

/** @param {unknown} pod @returns {pod is InstalledGateway} */
function hasGatewayIdentity(pod) {
  return (
    isRecord(pod) &&
    isRecord(pod.spec) &&
    isArray(pod.spec.containers) &&
    isRecord(pod.metadata) &&
    typeof pod.metadata.uid === "string" &&
    pod.metadata.uid.length > 0 &&
    typeof pod.metadata.name === "string" &&
    pod.metadata.name.length > 0
  );
}

/**
 * @typedef {{
 *   waitFor: <Result>(label: string, read: () => Promise<Result | undefined>, timeoutMs: number) => Promise<Result>,
 *   resources: (kind: string, placement: string, flag: string, selector: string) => Promise<unknown>,
 * }} GatewaySelection
 * @param {GatewaySelection} f
 * @param {{ checkpoint: (phase: string, visible: object, privateDetails?: object) => Promise<void> }} evidence
 * @param {string} placement
 * @param {string} agentId
 * @param {string} revisionId
 * @param {string} image
 * @returns {Promise<InstalledGateway>}
 */
export async function waitForInstalledGateway(f, evidence, placement, agentId, revisionId, image) {
  /** @type {Record<string, number> | null} */
  let last = null;
  let listing = false;
  /** @type {InstalledGateway} */
  let gateway;
  try {
    gateway = await f.waitFor(
      "one ready Gateway Pod for the installed Agent revision",
      async () => {
        listing = true;
        const pods = await observeConnectedOperation("gateway-selection-list", () =>
          f.resources(
            "pods",
            placement,
            "--selector",
            `openclaw.dev/agent=${agentId},openclaw.dev/workload-role=gateway`,
          ),
        );
        assert.ok(isArray(pods), "expected Gateway Pod list");
        const owned = pods.filter((pod) => ownsGateway(pod, agentId));
        const live = owned.filter((pod) => !record(record(pod).metadata).deletionTimestamp);
        const current = live.filter((pod) => matchesGatewayRevision(pod, revisionId));
        const matchingImage = current.filter((pod) => gatewayImageMatches(pod, image));
        const ready = matchingImage.filter(gatewayRunningAndReady);
        last = {
          owned: owned.length,
          deleting: owned.length - live.length,
          stale: live.length - current.length,
          current: current.length,
          wrongImage: current.length - matchingImage.length,
          pending: current.filter((pod) => record(record(pod).status).phase === "Pending").length,
          ready: ready.length,
        };
        listing = false;
        if (current.length === 1 && ready.length === 1 && hasGatewayIdentity(ready[0])) {
          return ready[0];
        }
        return undefined;
      },
      120_000,
    );
  } catch (error) {
    // The outer failure formatter intentionally drops assertion text. Keep the
    // last successful list summary separately, including when the next read fails.
    await evidence
      .checkpoint("gateway-selection-failed", {
        outcome: listing ? "read-error" : "timeout",
        last,
      })
      .catch(() => {});
    throw error;
  }
  await evidence.checkpoint("gateway-selected", { last }, { gatewayUid: gateway.metadata.uid });
  return gateway;
}

/** @typedef {Omit<Parameters<ReturnType<typeof createOpenShellKubernetesFixture>["requestCodexTurnFromGatewayPod"]>[0], "namespace" | "gatewayPod" | "container">} GatewayTurnOptions */

/**
 * @template Snapshot
 * @param {{
 *   maybeResource: (kind: string, name: string, placement: string) => Promise<unknown>,
 *   requestCodexTurnFromGatewayPod: (turn: GatewayTurnOptions & { namespace: string, gatewayPod: string, container: string }) => Promise<unknown>,
 * }} f
 * @param {{ ledger: Pick<import("./egress-upgrade-contracts.ts").ConnectedEvidenceLedger, "gatewayExecTarget">, checkpoint: (phase: string, details: object) => Promise<unknown> }} evidence
 * @param {{ placement: string, agentId: string, revisionId: string, image: string, gateway: InstalledGateway,
 *   phase: string, custodyTransitions: { snapshot: () => Promise<Snapshot> }, expected?: string }} selection
 * @param {GatewayTurnOptions} turn
 */
export async function requestInstalledGatewayTurn(
  f,
  evidence,
  { placement, agentId, revisionId, image, gateway, phase, custodyTransitions, expected },
  turn,
) {
  const before = await custodyTransitions.snapshot();
  const { name, uid } = gateway.metadata;
  const observation = { phase, outcome: "read-error" };
  evidence.ledger.gatewayExecTarget = observation;
  const current = await observeConnectedOperation("gateway-exec-target-get", () =>
    f.maybeResource("pod", name, placement),
  );
  const metadata = record(record(current).metadata);
  if (!current) {
    observation.outcome = "absent";
  } else if (metadata.uid !== uid) {
    observation.outcome = "replaced";
  } else if (
    !ownsGateway(current, agentId) ||
    !matchesGatewayRevision(current, revisionId) ||
    metadata.deletionTimestamp ||
    !gatewayImageMatches(current, image) ||
    !gatewayRunningAndReady(current)
  ) {
    observation.outcome = "ineligible";
  } else {
    observation.outcome = "eligible";
  }
  if (observation.outcome !== "eligible") {
    await evidence
      .checkpoint("gateway-exec-blocked", { outcome: observation.outcome })
      .catch(() => {});
    assert.fail("the selected Gateway Pod changed or stopped serving before exec");
  }
  // Kubernetes exec addresses the Pod by name. This read narrows the race but
  // cannot bind exec to a UID atomically. Propagate uncertainty without replay.
  const result = await f.requestCodexTurnFromGatewayPod({
    ...turn,
    namespace: placement,
    gatewayPod: name,
    container: gatewayContainer,
  });
  const nativeTurnResult = summarizeGatewayTurnResult(expected, result);
  // checkpoint retains the summary in memory before attempting the durable write.
  await evidence
    .checkpoint("gateway-turn-result", { turnPhase: phase, nativeTurnResult })
    .catch(() => {});
  return { before, result, nativeTurnResult };
}
