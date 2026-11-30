import { asRecord, sha256Hex } from "../../packages/utils/src/index.ts";

export function hasReadyCondition(pod: unknown): boolean {
  const conditions = asRecord(asRecord(pod)?.status)?.conditions;
  if (!Array.isArray(conditions)) {
    return false;
  }
  return conditions.some((condition: unknown) => {
    const fields = asRecord(condition);
    return fields?.type === "Ready" && fields.status === "True";
  });
}

type PodReader = (kind: "pods", namespace: string) => Promise<readonly unknown[] | undefined>;
type IdentifiedPod = { metadata: { name: string; uid: string } };

function isReadyOwnedPod(
  pod: unknown,
  agentId: string,
  role: "agent" | "gateway",
): pod is IdentifiedPod {
  const record = asRecord(pod);
  const metadata = asRecord(record?.metadata);
  const labels = asRecord(metadata?.labels);
  return (
    typeof metadata?.name === "string" &&
    metadata.name !== "" &&
    typeof metadata.uid === "string" &&
    metadata.uid !== "" &&
    metadata.deletionTimestamp === undefined &&
    labels?.["openclaw.dev/workload-role"] === role &&
    labels["openclaw.dev/agent"] === agentId &&
    asRecord(record?.status)?.phase === "Running" &&
    hasReadyCondition(pod)
  );
}

function isReadyAgentPod(pod: unknown, agentId: string, revisionId: string): pod is IdentifiedPod {
  return (
    isReadyOwnedPod(pod, agentId, "agent") &&
    asRecord(asRecord(pod.metadata)?.labels)?.["openclaw.dev/revision"] === revisionId
  );
}

export async function readReadyAgentPod(
  resources: PodReader,
  topology: { placement: string; agent: { id: string }; revision: { id: string } },
  revisionId = topology.revision.id,
  previousUid?: string,
) {
  const pods = await resources("pods", topology.placement);
  return pods?.find(
    (pod): pod is IdentifiedPod =>
      isReadyAgentPod(pod, topology.agent.id, revisionId) && pod.metadata.uid !== previousUid,
  );
}

export function gatewayRevisionConfigMapName(agentId: string, revisionId: string): string {
  return `gateway-${sha256Hex(agentId, 12)}-rev-${sha256Hex(revisionId, 12)}`;
}

function findReadyGatewayPod(
  pods: readonly unknown[] | undefined,
  agentId: string,
  revisionId: string,
  previousUid?: string,
) {
  const configMapName = gatewayRevisionConfigMapName(agentId, revisionId);
  return pods?.find((pod): pod is IdentifiedPod => {
    if (!isReadyOwnedPod(pod, agentId, "gateway") || pod.metadata.uid === previousUid) {
      return false;
    }
    const volumes = asRecord(asRecord(pod)?.spec)?.volumes;
    return (
      Array.isArray(volumes) &&
      volumes.some(
        (volume: unknown) => asRecord(asRecord(volume)?.configMap)?.name === configMapName,
      )
    );
  });
}

export async function readReadyGatewayPod(
  resources: PodReader,
  topology: { gatewayPlacement: string; agent: { id: string } },
  revisionId: string,
  previousUid?: string,
) {
  const pods = await resources("pods", topology.gatewayPlacement);
  return findReadyGatewayPod(pods, topology.agent.id, revisionId, previousUid);
}

type TopologyPodSelection = {
  placement: string;
  gatewayPlacement: string;
  mode: "embedded" | "dedicated";
  agentId: string;
  revisionId: string;
};

// Rollouts can replace these complete Kubernetes records after startup.
type TopologyPods = {
  gatewayPod: Record<string, unknown>;
  harnessPod: Record<string, unknown> | undefined;
};

export async function readReadyTopologyPods(
  resources: PodReader,
  { placement, gatewayPlacement, mode, agentId, revisionId }: TopologyPodSelection,
): Promise<TopologyPods | undefined> {
  const shared = placement === gatewayPlacement;
  const local = resources("pods", placement);
  const [agentPods, gatewayPods] = await Promise.all([
    local,
    shared ? local : resources("pods", gatewayPlacement),
  ]);
  if (!agentPods || !gatewayPods) {
    return undefined;
  }
  // Count every Ready Pod, including peers and terminating Pods, before selecting by identity.
  const inventory = shared ? agentPods : [...agentPods, ...gatewayPods];
  if (inventory.filter(hasReadyCondition).length !== (mode === "dedicated" ? 2 : 1)) {
    return undefined;
  }
  const gatewayPod = findReadyGatewayPod(gatewayPods, agentId, revisionId);
  if (!gatewayPod) {
    return undefined;
  }
  if (mode === "embedded") {
    return { gatewayPod, harnessPod: undefined };
  }
  const harnessPod = agentPods.find((pod) => isReadyAgentPod(pod, agentId, revisionId));
  return harnessPod ? { gatewayPod, harnessPod } : undefined;
}
