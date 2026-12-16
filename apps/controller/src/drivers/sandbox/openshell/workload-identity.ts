import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { V1ConfigMap } from "@kubernetes/client-node";
import { postgresAgentWorkloads, type PostgresQueryClient } from "@openclaw-enterprise/occ";
import { numericErrorStatus } from "@openclaw-enterprise/utils";

import type { OpenShellGateway } from "../../../backends/openshell/backend.ts";
import { withComputeAbortSignal } from "../../compute/operation-context.ts";
import { assertProviderStatusReady } from "../../credential-proxy/openshell/driver.ts";
import type { KubernetesAuthentication } from "../../kubernetes/authentication.ts";
import {
  createKubernetesClientConfiguration,
  createKubernetesObjectClient,
} from "../../kubernetes/client.ts";
import { runtimeProviderName } from "./managed.ts";
import {
  matchesPod,
  supervisorName,
  workloadLabel,
  workloadNames,
  workloadPair,
  type Pair,
  type WorkloadProfile,
} from "./workload-pods.ts";

type Registry = ReturnType<typeof postgresAgentWorkloads>;
type Candidate = Awaited<ReturnType<Registry["candidates"]>>[number];
type Emit = (event: Readonly<Record<string, unknown>>) => void;

async function readyUntil(
  gateway: OpenShellGateway,
  pair: Pair,
  profile: WorkloadProfile,
  signal: AbortSignal,
) {
  const { tenant, sandbox: name } = workloadNames(pair, profile);
  const client = gateway.clientForNamespace(tenant);
  const sandbox = await client.getSandbox({ workspace: tenant, name }, signal);
  const providerName = runtimeProviderName(pair.agentId);
  if (
    sandbox?.id !== pair.sandboxId ||
    sandbox.name !== name ||
    sandbox.annotations["openclaw.dev/namespace-id"] !== pair.namespaceId ||
    sandbox.annotations["openclaw.dev/agent-id"] !== pair.agentId ||
    sandbox.annotations["openclaw.dev/revision-id"] !== pair.revisionId ||
    !Array.isArray(sandbox.spec?.providers) ||
    !sandbox.spec.providers.includes(providerName) ||
    !client.getSandboxConfig
  ) {
    return;
  }
  const [provider, config, status] = await Promise.all([
    client.getProvider(tenant, providerName, signal),
    client.getSandboxConfig(tenant, name, signal),
    client.getSandboxProviderStatus(tenant, name, providerName, signal),
  ]);
  const report = status.observed?.upstreamIdentity;
  if (
    !provider?.id ||
    !report ||
    report.host !== profile.host ||
    report.port !== profile.port ||
    report.spiffeId !== pair.spiffeId ||
    !/^[a-f0-9]{64}$/.test(report.certificateSha256)
  ) {
    return;
  }
  // The certificate belongs to the same supervisor session and policy as the installed provider.
  assertProviderStatusReady(status, {
    kind: "PROVIDER_MUTATION_KIND_OBSERVE",
    workspace: tenant,
    sandboxName: name,
    sandboxId: pair.sandboxId,
    provider: { id: provider.id, name: providerName, resourceVersion: provider.resourceVersion },
    attachmentEpoch: config.provider_attachment_epoch,
    providerEnvRevision: config.provider_env_revision,
    configRevision: config.config_revision,
    policyHash: config.policy_hash,
    mainProcessInstanceId: sandbox.mainProcessInstanceId,
  });
  const seen = Date.parse(status.observedTime ?? "");
  const now = Date.now();
  const until = Math.min(seen + 15_000, Date.parse(report.expireTime));
  return seen <= now && now < until ? new Date(until) : undefined;
}

export async function openShellWorkloadIdentity(
  profile: WorkloadProfile,
  driverId: string,
  authentication: KubernetesAuthentication,
  gateway: OpenShellGateway,
) {
  const { sdk, clientConfiguration } = await createKubernetesClientConfiguration(
    authentication,
    (m) => new Error(m),
  );
  const objects = createKubernetesObjectClient(sdk, clientConfiguration);
  const core = new sdk.CoreV1Api(clientConfiguration);
  // With resourceVersion unset, the API server must return a Most Recent read.
  const readPod = (namespace: string, name: string) => core.readNamespacedPod({ namespace, name });

  async function verifyPods(pair: Pair, pending: boolean) {
    const names = workloadNames(pair, profile);
    const deadline = AbortSignal.timeout(1_500);
    async function check(role: "workload" | "supervisor", name: string, uid: string) {
      try {
        const pod = await withComputeAbortSignal(deadline, () => readPod(names.workspace, name));
        if (deadline.aborted || !pod.metadata?.uid) {
          return "unknown";
        }
        if (pod.metadata.deletionTimestamp || pod.metadata.uid !== uid) {
          return "lost";
        }
        return matchesPod(pod, role, pair, profile, pending) ? "verified" : "invalid";
      } catch (error) {
        return numericErrorStatus(error) === 404 ? "lost" : "unknown";
      }
    }
    const results = await Promise.all([
      check("workload", names.sandbox, pair.workloadUid),
      check("supervisor", supervisorName(pair.sandboxId), pair.supervisorUid),
    ]);
    if (results.includes("lost")) {
      return "lost";
    }
    if (results.includes("unknown")) {
      return "unknown";
    }
    return results.includes("invalid") ? "invalid" : "verified";
  }

  async function enroll(registry: Registry, agent: Candidate, signal: AbortSignal, emit: Emit) {
    if (agent.spiffeId && agent.state) {
      const existing = await registry.assignment(agent.spiffeId, agent.state);
      if (!existing) {
        return;
      }
      const result = await verifyPods(existing, agent.state === "pending");
      if (result === "lost") {
        await registry.retire(agent.spiffeId);
      }
      if (agent.state === "active" || result !== "verified") {
        return;
      }
    }
    const names = workloadNames(agent, profile);
    const ref = {
      apiVersion: "agents.x-k8s.io/v1beta1",
      kind: "Sandbox",
      metadata: { namespace: names.workspace, name: names.sandbox },
    };
    const [target, sandbox, workload] = await Promise.all([
      objects.read<V1ConfigMap>({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { namespace: names.tenant, name: names.target },
      }),
      objects.read(ref),
      readPod(names.workspace, names.sandbox),
    ]);
    const pair = workloadPair(agent, profile, target, sandbox, workload.spec?.nodeName ?? "");
    if (!pair || !matchesPod(workload, "workload", pair, profile, true)) {
      return;
    }
    const name = supervisorName(pair.sandboxId);
    const supervisor = await readPod(names.workspace, name);
    if (
      !matchesPod(supervisor, "supervisor", pair, profile, true) ||
      sandbox.metadata?.resourceVersion !== (await objects.read(ref)).metadata?.resourceVersion
    ) {
      return;
    }
    // Commit the reservation before SPIRE can issue a credential. Stop also retires pending rows.
    if (!agent.spiffeId) {
      await registry.reserve(pair);
    }
    if (!isDeepStrictEqual(await registry.assignment(pair.spiffeId, "pending"), pair)) {
      return;
    }
    if (!supervisor.metadata?.labels?.[workloadLabel]) {
      await core.patchNamespacedPod(
        {
          namespace: names.workspace,
          name,
          body: [
            { op: "test", path: "/metadata/uid", value: pair.supervisorUid },
            {
              op: "test",
              path: "/metadata/resourceVersion",
              value: supervisor.metadata?.resourceVersion,
            },
            {
              op: "add",
              path: "/metadata/labels/openclaw.dev~1workload-uid",
              value: pair.workloadUid,
            },
          ],
        },
        sdk.setHeaderOptions("Content-Type", "application/json-patch+json"),
      );
      return;
    }
    const until = await readyUntil(gateway, pair, profile, signal);
    signal.throwIfAborted();
    if (until && (await registry.activate(pair.spiffeId, until))) {
      emit({
        event: "worker.identity.activated",
        agentId: pair.agentId,
        revisionId: pair.revisionId,
      });
    }
  }

  async function reconcile(db: PostgresQueryClient, signal: AbortSignal, emit: Emit) {
    const registry = postgresAgentWorkloads(db, driverId);
    let nextSweep = 0;
    while (!signal.aborted) {
      const sweep = Date.now() >= nextSweep;
      try {
        let after = "";
        while (!signal.aborted) {
          const candidates = await registry.candidates(after, sweep);
          if (!candidates.length) {
            break;
          }
          for (const agent of candidates) {
            if (signal.aborted) {
              return;
            }
            after = agent.agentId;
            const budget = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
            try {
              await withComputeAbortSignal(budget, () => enroll(registry, agent, budget, emit));
            } catch {
              if (sweep && !signal.aborted) {
                emit({ event: "worker.identity.unavailable", agentId: agent.agentId });
              }
            }
          }
        }
      } catch {
        if (sweep && !signal.aborted) {
          emit({ event: "worker.identity.unavailable" });
        }
      }
      if (sweep) {
        nextSweep = Date.now() + 60_000;
      }
      await sleep(2_000, undefined, { signal }).catch(() => {});
    }
  }

  return { profile, driverId, verifyExecution: (pair: Pair) => verifyPods(pair, false), reconcile };
}
