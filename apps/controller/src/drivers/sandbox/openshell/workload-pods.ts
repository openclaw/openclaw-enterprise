import type { KubernetesObject, V1ConfigMap, V1Container, V1Pod } from "@kubernetes/client-node";
import type { WorkloadAgent, WorkloadAssignment } from "@openclaw-enterprise/occ";

import { MANAGED_BY, MANAGED_BY_LABEL } from "../../../backends/openshell/backend.ts";
import { credentialDeploymentTargetName } from "../../compute/kubernetes/credential-target-name.ts";
import { managedNamespaceName } from "../../compute/kubernetes/namespace-name.ts";
import { agentSandboxName } from "./managed.ts";

export type Pair = WorkloadAgent & WorkloadAssignment;

export interface WorkloadProfile {
  readonly trustDomain: string;
  readonly host: string;
  readonly port: number;
  readonly gatewayId: string;
  readonly supervisorImage: string;
  readonly workloadImage: string;
}

export const workloadLabel = "openclaw.dev/workload-uid";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function workloadNames(agent: WorkloadAgent, profile: WorkloadProfile) {
  const tenant = managedNamespaceName(agent.namespaceId);
  return {
    tenant,
    workspace: `openshell-${profile.gatewayId}-${tenant}`,
    sandbox: agentSandboxName(agent.agentId),
    target: credentialDeploymentTargetName(agent.agentId, agent.revisionId),
  };
}

export function supervisorName(sandboxId: string) {
  return `os-supervisor-${sandboxId}`;
}

function subject(
  profile: WorkloadProfile,
  workspace: string,
  workload: string,
  supervisor: string,
) {
  return `spiffe://${profile.trustDomain}/ns/${workspace}/agent-pod/${workload}/via/${supervisor}`;
}

// Names locate candidates. The immutable Compute reference and both Sandbox
// generation markers bind the pods to the deployed revision.
export function workloadPair(
  agent: WorkloadAgent,
  profile: WorkloadProfile,
  target: V1ConfigMap,
  sandbox: KubernetesObject,
  nodeName: string,
): Pair | undefined {
  const names = workloadNames(agent, profile);
  const t = target.metadata;
  const sandboxId = target.data?.sandboxId;
  if (
    !t?.uid ||
    t.deletionTimestamp ||
    t.namespace !== names.tenant ||
    t.name !== names.target ||
    t.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY ||
    target.immutable !== true ||
    !sandboxId ||
    !uuid.test(sandboxId)
  ) {
    return undefined;
  }
  for (const [key, id] of Object.entries({
    namespace: agent.namespaceId,
    agent: agent.agentId,
    revision: agent.revisionId,
    "service-principal": agent.principalId,
  })) {
    if (
      t.labels["openclaw.dev/" + key] !== id ||
      t.annotations?.[`openclaw.dev/${key}-id`] !== id
    ) {
      return undefined;
    }
  }
  const metadata = sandbox.metadata;
  const runtime = (key: string) => metadata?.annotations?.["openshell.ai/sandbox-runtime-" + key];
  const workloadUid = runtime("workload-uid");
  const supervisorUid = runtime("supervisor-uid");
  const generation = runtime("generation");
  if (
    !metadata?.uid ||
    metadata.deletionTimestamp ||
    !metadata.resourceVersion ||
    metadata.namespace !== names.workspace ||
    metadata.name !== names.sandbox ||
    metadata.labels?.["openshell.ai/sandbox-id"] !== sandboxId ||
    metadata.labels["openshell.ai/sandbox-name"] !== names.sandbox ||
    metadata.labels["openshell.ai/sandbox-workspace"] !== names.tenant ||
    metadata.labels["openshell.ai/gateway-id"] !== profile.gatewayId ||
    // OpenShell uses different generation formats on creation and replacement.
    !generation?.trim() ||
    runtime("control-generation") !== generation ||
    runtime("supervisor-session") !== undefined ||
    (runtime("supervisor-topology") ?? "dedicated") !== "dedicated" ||
    !workloadUid ||
    !uuid.test(workloadUid) ||
    !supervisorUid ||
    !uuid.test(supervisorUid) ||
    workloadUid === supervisorUid ||
    !nodeName
  ) {
    return undefined;
  }
  return {
    agentId: agent.agentId,
    principalId: agent.principalId,
    namespaceId: agent.namespaceId,
    revisionId: agent.revisionId,
    sandboxId,
    sandboxUid: metadata.uid,
    generation,
    nodeName,
    workloadUid,
    supervisorUid,
    spiffeId: subject(profile, names.workspace, workloadUid, supervisorUid),
    destination: `${profile.host}:${profile.port}`,
  };
}

function unprivileged(container: V1Container) {
  const security = container.securityContext;
  return (
    security?.runAsNonRoot === true &&
    !security.privileged &&
    security.allowPrivilegeEscalation === false &&
    security.capabilities?.drop?.includes("ALL") &&
    !security.capabilities.add?.length
  );
}

export function matchesPod(
  pod: V1Pod,
  role: "workload" | "supervisor",
  pair: Pair,
  profile: WorkloadProfile,
  pending: boolean,
) {
  const names = workloadNames(pair, profile);
  const worker = role === "workload";
  const meta = pod.metadata;
  const owner = meta?.ownerReferences?.[0];
  const spec = pod.spec;
  const container = spec?.containers[0];
  if (
    pair.spiffeId !== subject(profile, names.workspace, pair.workloadUid, pair.supervisorUid) ||
    pair.destination !== `${profile.host}:${profile.port}` ||
    meta?.namespace !== names.workspace ||
    !meta.resourceVersion ||
    meta.deletionTimestamp ||
    meta.uid !== (worker ? pair.workloadUid : pair.supervisorUid) ||
    meta.name !== (worker ? names.sandbox : supervisorName(pair.sandboxId)) ||
    meta.labels?.["openshell.ai/boundary-pair"] !== pair.sandboxId ||
    meta.labels["openshell.ai/boundary-role"] !== role ||
    meta.ownerReferences?.length !== 1 ||
    owner?.uid !== pair.sandboxUid ||
    owner.name !== names.sandbox ||
    owner.kind !== "Sandbox" ||
    owner.apiVersion !== "agents.x-k8s.io/v1beta1" ||
    (worker && owner.controller !== true) ||
    pod.status?.phase !== "Running" ||
    spec?.nodeName !== pair.nodeName ||
    spec.serviceAccountName !== "openshell-sandbox" ||
    spec.automountServiceAccountToken !== false ||
    spec.hostPID ||
    spec.hostIPC ||
    spec.hostNetwork ||
    spec.shareProcessNamespace ||
    spec.ephemeralContainers?.length ||
    spec.volumes?.some((volume) => volume.hostPath) ||
    spec.containers.length !== 1 ||
    !container ||
    !unprivileged(container) ||
    container.name !== (worker ? "agent" : "supervisor") ||
    container.image !== (worker ? profile.workloadImage : profile.supervisorImage)
  ) {
    return false;
  }
  const sockets = (spec.volumes ?? []).filter((volume) => volume.csi?.driver === "csi.spiffe.io");
  const tokens = (spec.volumes ?? []).flatMap((volume) =>
    (volume.projected?.sources ?? []).filter((source) => source.serviceAccountToken),
  );
  if (worker) {
    return (
      !sockets.length &&
      !tokens.length &&
      meta.labels["openclaw.dev/agent"] === pair.agentId &&
      meta.labels["openclaw.dev/namespace"] === pair.namespaceId &&
      (spec.initContainers ?? []).every(
        (init) => init.restartPolicy !== "Always" && unprivileged(init),
      )
    );
  }
  const bound = meta.labels[workloadLabel];
  const socket = sockets[0];
  const mounts = container.volumeMounts?.filter(
    (m) => m.name === socket?.name || m.mountPath === "/spiffe-workload-api",
  );
  const mount = mounts?.[0];
  return (
    (bound === pair.workloadUid || (pending && bound === undefined)) &&
    container.securityContext?.readOnlyRootFilesystem === true &&
    !spec.initContainers?.length &&
    tokens.length === 1 &&
    tokens[0]?.serviceAccountToken?.audience === "openshell-gateway" &&
    sockets.length === 1 &&
    socket?.csi?.readOnly === true &&
    mounts?.length === 1 &&
    mount?.name === socket.name &&
    mount.readOnly === true &&
    mount.mountPath === "/spiffe-workload-api" &&
    !mount.subPath &&
    !mount.subPathExpr &&
    !mount.mountPropagation
  );
}
