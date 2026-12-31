import { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import type { KubernetesObject, KubernetesObjectApi } from "@kubernetes/client-node";
import type {
  SandboxHarnessObservation,
  SandboxLogContext,
  SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  DependencyUnavailableError,
  TransientDependencyError,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { managedNamespaceName } from "../../compute/kubernetes/namespace-name.ts";
import { withComputeAbortSignal } from "../../compute/operation-context.ts";
import {
  AGENT,
  api,
  type ExecutionContext,
  harnessResourceRef,
  isPodUid,
  listRevisionResources,
  MANAGED,
  owned,
  OWNER,
  read,
  REVISION,
  type RevisionScope,
  revisionLabels,
} from "./ownership.ts";
import type { Readiness } from "./release.ts";

export function podReady(pod: unknown): boolean {
  const status = asRecord(asRecord(pod)?.status);
  const conditions = Array.isArray(status?.conditions) ? status.conditions : [];
  return conditions.some(
    (condition) => asRecord(condition)?.type === "Ready" && asRecord(condition)?.status === "True",
  );
}

export function awaitingLauncher(): never {
  throw new ActivationPendingError(
    "CREDENTIAL_ACTIVATION_PENDING",
    "Waiting for the held Box launcher.",
  );
}

export function listenerState(statuses: unknown = []): Record<string, unknown> | undefined {
  if (!Array.isArray(statuses)) {
    throw new DependencyUnavailableError("Invalid Strands init container statuses.");
  }
  let state: Record<string, unknown> | undefined;
  for (const entry of statuses) {
    const container = asRecord(entry);
    if (typeof container?.name !== "string" || !container.name) {
      throw new DependencyUnavailableError("Invalid Strands init container statuses.");
    }
    if (container.name === "initialize-listener") {
      const current = asRecord(container.state);
      if (state || !current || Object.keys(current).length !== 1) {
        throw new DependencyUnavailableError("Invalid Strands listener state.");
      }
      state = current;
    }
  }
  return state;
}

export function normalContainerWait(waiting: unknown): boolean {
  const state = asRecord(waiting);
  return (
    !!state &&
    (state.reason === undefined ||
      state.reason === "ContainerCreating" ||
      state.reason === "PodInitializing")
  );
}

export function containerState(
  containers: (Record<string, unknown> | undefined)[],
  name: string,
): "starting" | "running" | "exited" | "unknown" {
  const matches = containers.filter((entry) => entry?.name === name);
  if (matches.length > 1) {
    throw new DependencyUnavailableError("Ambiguous Strands container status.");
  }
  const container = matches[0];
  if (!container) {
    return "starting";
  }
  const { restartCount, state = {}, lastState = {} } = container;
  const current = asRecord(state);
  const previous = asRecord(lastState);
  const exited = (candidate: Record<string, unknown> | undefined) =>
    candidate &&
    Object.keys(candidate).length === 1 &&
    Number.isSafeInteger(asRecord(candidate.terminated)?.exitCode);
  // A container restart keeps the Pod UID but replaces the original execution.
  if (
    (typeof restartCount === "number" && Number.isSafeInteger(restartCount) && restartCount > 0) ||
    exited(current) ||
    exited(previous)
  ) {
    return "exited";
  }
  if (restartCount === 0 && current && previous && Object.keys(previous).length === 0) {
    const stateCount = Object.keys(current).length;
    if (stateCount === 1 && asRecord(current.running)) {
      return "running";
    }
    if (stateCount === 0 || (stateCount === 1 && normalContainerWait(current.waiting))) {
      return "starting";
    }
  }
  return "unknown";
}

export function executionState(
  pod: KubernetesObject,
  statuses: unknown = [],
): "starting" | "running" | "exited" {
  if (!Array.isArray(statuses)) {
    throw new DependencyUnavailableError("Invalid Strands container statuses.");
  }
  const containers = statuses.map(asRecord);
  if (containers.some((entry) => typeof entry?.name !== "string" || !entry.name)) {
    throw new DependencyUnavailableError("Invalid Strands container statuses.");
  }
  // The TLS supervisor and the Box launcher can live in separate containers.
  // A missing status for a declared launcher cannot establish readiness.
  const declared = asRecord(asRecord(pod)?.spec)?.containers;
  const hasLauncher =
    containers.some((entry) => entry?.name === "box-workload") ||
    (Array.isArray(declared) && declared.some((entry) => asRecord(entry)?.name === "box-workload"));
  const states = [containerState(containers, "agent")];
  if (hasLauncher) {
    states.push(containerState(containers, "box-workload"));
  }
  // A confirmed exit in either role takes precedence over an unfamiliar wait.
  if (states.includes("exited")) {
    return "exited";
  }
  if (states.includes("unknown")) {
    throw new DependencyUnavailableError("Invalid Strands execution container status.");
  }
  return states.includes("starting") ? "starting" : "running";
}

export function listenerReceipt(ref: SandboxResourceRef) {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: ref.resourceName + "-listener", namespace: ref.namespaceName },
  };
}

export function listenerLeaf(
  pem: unknown,
  podUid: string,
  ref: SandboxResourceRef,
): X509Certificate {
  if (
    typeof pem !== "string" ||
    pem.length > 4096 ||
    !/^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/u.test(
      pem.trim(),
    )
  ) {
    throw new Error("Invalid Strands execution certificate evidence.");
  }
  const leaf = new X509Certificate(pem);
  const hostOptions = { subject: "never" } as const;
  if (
    leaf.ca ||
    leaf.subject !== "CN=" + podUid ||
    !leaf.checkHost(`${ref.resourceName}.${ref.namespaceName}.svc`, hostOptions) ||
    !leaf.checkHost(`${ref.resourceName}-status.${ref.namespaceName}.svc`, hostOptions) ||
    !leaf.verify(leaf.publicKey)
  ) {
    throw new Error("Strands listener identity does not match its Pod and Services.");
  }
  return leaf;
}

export function pinnedListener(
  driverId: string,
  namespaceId: string,
  ref: SandboxResourceRef,
  receipt: KubernetesObject,
) {
  owned(receipt, namespaceId, driverId);
  const object = asRecord(receipt);
  const data = asRecord(object?.data);
  if (
    receipt.metadata?.name !== ref.resourceName + "-listener" ||
    object?.immutable !== true ||
    receipt.metadata.deletionTimestamp ||
    typeof data?.deploymentUid !== "string" ||
    !data.deploymentUid ||
    !isPodUid(data.podUid)
  ) {
    throw new Error("Strands execution receipt ownership changed.");
  }
  return {
    deploymentUid: data.deploymentUid,
    podUid: data.podUid,
    certificate: listenerLeaf(data.certificate, data.podUid, ref),
  };
}

export async function livePod(
  driverId: string,
  context: RevisionScope & Pick<ExecutionContext, "signal" | "kubernetes">,
  uid: string,
) {
  const ref = harnessResourceRef(driverId, context);
  const metadata = { name: ref.resourceName, namespace: ref.namespaceName };
  const items = await listRevisionResources(
    api(context),
    "Pod",
    context.namespace.name,
    revisionLabels(driverId, context),
    context.signal,
  );
  if (items.length === 0) {
    throw new TransientDependencyError(
      "sandbox_gateway",
      "unavailable",
      "Awaiting the first Strands execution Pod.",
    );
  }
  const pod = items.length === 1 ? items[0] : undefined;
  const owner = pod?.metadata?.ownerReferences?.find((item) => item.controller === true);
  if (
    !isPodUid(pod?.metadata?.uid) ||
    pod.metadata.deletionTimestamp ||
    owner?.kind !== "ReplicaSet" ||
    owner.apiVersion !== "apps/v1" ||
    !owner.uid ||
    !owner.name
  ) {
    throw new DependencyUnavailableError("Awaiting one Strands execution Pod.");
  }
  const rs = await read(context, {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    metadata: { ...metadata, name: owner.name },
  });
  const controller = rs?.metadata?.ownerReferences?.find((item) => item.controller === true);
  if (
    rs?.metadata?.uid !== owner.uid ||
    rs.metadata.deletionTimestamp ||
    controller?.kind !== "Deployment" ||
    controller.apiVersion !== "apps/v1" ||
    controller.name !== metadata.name ||
    controller.uid !== uid
  ) {
    throw new Error("Strands Pod does not belong to the prepared Deployment.");
  }
  return {
    ...pod,
    metadata: {
      ...pod.metadata,
      ...(pod.metadata.name !== undefined && { name: pod.metadata.name }),
      uid: pod.metadata.uid,
    },
  };
}

export async function listenerCertificate(
  driverId: string,
  context: ExecutionContext,
  readOnly = false,
  verifyBeforeWrite?: () => Promise<void>,
): Promise<X509Certificate> {
  const ref = harnessResourceRef(driverId, context);
  const metadata = { name: ref.resourceName, namespace: ref.namespaceName };
  const deployment = await read(context, { apiVersion: "apps/v1", kind: "Deployment", metadata });
  if (!deployment?.metadata?.uid || deployment.metadata.deletionTimestamp) {
    throw new DependencyUnavailableError("The Strands execution Deployment is unavailable.");
  }
  owned(deployment, context.namespace.id, driverId);
  const uid = deployment.metadata.uid;
  const labels = revisionLabels(driverId, context);
  const receipt = listenerReceipt(ref);
  const pinned = (resource: KubernetesObject) => {
    const pin = pinnedListener(driverId, context.namespace.id, ref, resource);
    if (pin.deploymentUid !== uid) {
      throw new Error("Strands execution receipt ownership changed.");
    }
    return pin.certificate;
  };
  const existing = await read(context, receipt);
  if (existing) {
    return pinned(existing);
  }
  if (readOnly) {
    awaitingLauncher();
  }
  const pod = await livePod(driverId, context, uid);
  const pending = (message: string) =>
    new TransientDependencyError("sandbox_gateway", "unavailable", message);
  const rawStatus = asRecord(pod)?.status;
  const status = asRecord(rawStatus);
  const phase = status?.phase;
  if (
    (rawStatus !== undefined && !status) ||
    (phase !== undefined && phase !== "Pending" && phase !== "Running")
  ) {
    throw new DependencyUnavailableError("The Strands execution Pod cannot serve the listener.");
  }
  const state = listenerState(status?.initContainerStatuses);
  const terminated = asRecord(state?.terminated);
  if (terminated?.exitCode !== 0) {
    // Only normal startup observations justify retrying without a certificate.
    if (!state || normalContainerWait(state.waiting) || asRecord(state.running)) {
      throw pending("Awaiting Strands listener certificate.");
    }
    throw new DependencyUnavailableError("Awaiting Strands listener certificate.");
  }
  if (executionState(pod, status?.containerStatuses) === "exited") {
    throw new DependencyUnavailableError("A Strands execution container has exited.");
  }
  const cert = listenerLeaf(terminated.message, pod.metadata.uid, ref);
  // Concurrent workers may observe different Pods. A single create wins.
  // Every retry uses the winner, including after the Deployment replaces a Pod.
  await verifyBeforeWrite?.();
  try {
    await api(context).create({
      ...receipt,
      metadata: { ...receipt.metadata, labels },
      immutable: true,
      data: {
        deploymentUid: uid,
        podUid: pod.metadata.uid,
        certificate: cert.toString(),
      },
    } as KubernetesObject);
  } catch (error) {
    const winner = await read(context, receipt);
    if (!winner) {
      throw error;
    }
    return pinned(winner);
  }
  return cert;
}

export async function probeReadiness(
  context: ExecutionContext & { readonly transportToken: string },
  certificate: X509Certificate,
  diagnosticAddress: string,
): Promise<Readiness> {
  context.signal.throwIfAborted();
  const route = "/revisions/" + encodeURIComponent(context.revision.id) + "/readiness";
  const timeout = AbortSignal.timeout(7500);
  return new Promise<Readiness>((resolve, reject) => {
    const unreadable = (cause: Error) => {
      if (context.signal.aborted) {
        reject(context.signal.reason);
        return;
      }
      reject(
        new TransientDependencyError(
          "sandbox_gateway",
          timeout.aborted ? "timeout" : "unreachable",
          "Strands Box did not answer the Harness status read.",
          { cause },
        ),
      );
    };
    const request = httpsRequest(
      new URL(`https://${diagnosticAddress}${route}`),
      {
        agent: false,
        ca: certificate.toString(),
        allowPartialTrustChain: true,
        rejectUnauthorized: true,
        checkServerIdentity: (host, peer) =>
          checkServerIdentity(host, peer) ??
          (certificate.raw.equals(peer.raw)
            ? undefined
            : new Error("Strands readiness TLS peer changed.")),
        headers: { authorization: `Bearer ${context.transportToken}` },
        signal: AbortSignal.any([context.signal, timeout]),
      },
      (response) => {
        let bytes = Buffer.alloc(0);
        response.on("data", (chunk) => {
          bytes = Buffer.concat([bytes, chunk]);
          if (bytes.length > 16384) {
            response.destroy(new Error("Invalid readiness response size"));
          }
        });
        response.on("error", unreadable);
        response.on("end", () => {
          if (response.statusCode === 200) {
            try {
              const result = asRecord(JSON.parse(bytes.toString()));
              if (result?.state === "serving" || result?.state === "starting") {
                return resolve({
                  state: result.state,
                  ...(result.staged !== undefined && { staged: result.staged }),
                });
              }
              if (result?.state === "failed" && result.runtimeFailure) {
                return resolve({ state: "failed", runtimeFailure: result.runtimeFailure });
              }
            } catch {
              // Malformed status follows the same unavailable path as an unknown state.
            }
          }
          unreadable(new Error("Readiness response unavailable"));
        });
      },
    );
    request.on("error", unreadable);
    request.end();
  });
}

export async function observeHarnessState(
  driverId: string,
  observerClient: () => Promise<KubernetesObjectApi>,
  context: SandboxLogContext,
): Promise<SandboxHarnessObservation> {
  const result = await observeExecution(driverId, observerClient, context);
  return result.state === "running" ? { state: "running" } : result;
}

export async function observeExecution(
  driverId: string,
  observerClient: () => Promise<KubernetesObjectApi>,
  context: RevisionScope & Pick<SandboxLogContext, "signal">,
  verifyOwner = false,
): Promise<SandboxHarnessObservation & { podUid?: string }> {
  const ref = harnessResourceRef(driverId, context);
  const { signal } = context;
  const labels = revisionLabels(driverId, context);
  try {
    const client = await observerClient();
    signal.throwIfAborted();
    const deployments = await listRevisionResources(
      client,
      "Deployment",
      context.namespace.name,
      labels,
      signal,
    );
    if (deployments.length === 0) {
      return { state: "lost", code: "SANDBOX_MISSING" };
    }
    const deployment = deployments.length === 1 ? deployments[0] : undefined;
    if (deployment?.metadata?.name !== ref.resourceName || !deployment.metadata.uid) {
      return { state: "unknown" };
    }
    owned(deployment, context.namespace.id, driverId);
    if (deployment.metadata.deletionTimestamp) {
      return { state: "lost", code: "SANDBOX_DELETING" };
    }
    const receipt = await withComputeAbortSignal(signal, () =>
      read({ ...context, kubernetes: client }, listenerReceipt(ref)),
    );
    signal.throwIfAborted();
    if (!receipt) {
      return { state: "starting" };
    }
    const pin = pinnedListener(driverId, context.namespace.id, ref, receipt);
    if (pin.deploymentUid !== deployment.metadata.uid) {
      return { state: "lost", code: "SANDBOX_MISSING" };
    }
    // Endpoint discovery verified the controller chain before recording the
    // immutable UIDs. A replacement with identical labels has a different UID.
    const pods = verifyOwner
      ? [
          await withComputeAbortSignal(signal, () =>
            livePod(driverId, { ...context, kubernetes: client }, pin.deploymentUid),
          ),
        ]
      : await listRevisionResources(client, "Pod", context.namespace.name, labels, signal);
    if (pods.some((pod) => !isPodUid(pod?.metadata?.uid))) {
      return { state: "unknown" };
    }
    const pinnedPods = pods.filter((pod) => pod.metadata?.uid === pin.podUid);
    if (pinnedPods.length === 0) {
      return { state: "lost", code: "SANDBOX_MISSING" };
    }
    const pod = pinnedPods[0]!;
    if (pinnedPods.length !== 1) {
      return { state: "unknown" };
    }
    if (pod.metadata?.deletionTimestamp) {
      return { state: "lost", code: "SANDBOX_DELETING" };
    }
    const status = asRecord(asRecord(pod)?.status);
    if (status?.phase === "Failed") {
      return { state: "lost", code: "SANDBOX_FAILED" };
    }
    if (status?.phase === "Succeeded") {
      return { state: "lost", code: "HARNESS_EXITED" };
    }
    const execution = executionState(pod, status?.containerStatuses);
    if (execution === "exited") {
      return { state: "lost", code: "HARNESS_EXITED" };
    }
    if (pods.length !== 1) {
      return { state: "unknown" };
    }
    if (status?.phase === "Pending") {
      return { state: "starting" };
    }
    if (status?.phase !== "Running" || !Array.isArray(status.conditions)) {
      return { state: "unknown" };
    }
    const ready = status.conditions.filter((entry) => asRecord(entry)?.type === "Ready");
    if (ready.length > 1) {
      return { state: "unknown" };
    }
    if (asRecord(ready[0])?.status !== "True") {
      return { state: "starting" };
    }
    return execution === "running"
      ? { state: "running", podUid: pin.podUid }
      : { state: "unknown" };
  } catch {
    signal.throwIfAborted();
    return { state: "unknown" };
  }
}

// The listener receipt pins the Pod that passed startup checks. A replacement
// with identical labels must never inherit a renewal for that execution.
export async function resolveRenewalPod(
  driverId: string,
  observerClient: () => Promise<KubernetesObjectApi>,
  namespaceId: string,
  workload: KubernetesObject,
  signal: AbortSignal,
) {
  owned(workload, namespaceId, driverId);
  if (workload.metadata?.deletionTimestamp) {
    throw new DependencyUnavailableError("The Box workload is retiring.");
  }
  const labels = workload.metadata!.labels!;
  const ref = {
    namespaceName: managedNamespaceName(namespaceId),
    resourceName: workload.metadata!.name!,
    agentId: labels[AGENT]!,
    revisionId: labels[REVISION]!,
  };
  let pin: ReturnType<typeof pinnedListener>;
  let pods: KubernetesObject[];
  try {
    const client = await observerClient();
    const receipt = await withComputeAbortSignal(signal, () => client.read(listenerReceipt(ref)));
    signal.throwIfAborted();
    pin = pinnedListener(driverId, namespaceId, ref, receipt);
    pods = await listRevisionResources(
      client,
      "Pod",
      ref.namespaceName,
      {
        [MANAGED]: labels[MANAGED]!,
        [OWNER]: namespaceId,
        [AGENT]: ref.agentId,
        [REVISION]: ref.revisionId,
      },
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof DependencyUnavailableError ||
      (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
    ) {
      throw error;
    }
    throw new DependencyUnavailableError("Cannot verify the original Box Pod for this renewal.");
  }
  const pod = pods.length === 1 ? pods[0]?.metadata : undefined;
  if (!pod?.name || pod.uid !== pin.podUid || pod.deletionTimestamp) {
    throw new DependencyUnavailableError("The original Box Pod cannot receive this renewal.");
  }
  return { podName: pod.name, podUid: pin.podUid };
}
