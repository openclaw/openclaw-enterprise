import type { ReleasedGatewayInspection } from "@openclaw-enterprise/contracts";
import type {
  BatchV1Api,
  CoreV1Api,
  NetworkingV1Api,
  V1Job,
  V1LabelSelector,
  V1Pod,
} from "@kubernetes/client-node";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, numericErrorStatus } from "@openclaw-enterprise/utils";
import { requireGatewayVersionCommissioning } from "../gateway-version-commissioning.ts";
import { computeWorkWaiting } from "../operation-context.ts";
import {
  GatewayPodAdmissionWaitEnded,
  GatewayVersionEvidenceFailure,
} from "../ownership-failure.ts";
import { OwnershipFailure, ConfigurationFailure } from "./failures.ts";
import { gatewayPlatformManifest } from "./gateway-version-image.ts";
import { NETWORK_PROFILE_LABEL } from "./resources/network.ts";

interface InspectionContext {
  readonly core: CoreV1Api;
  readonly batch: BatchV1Api;
  readonly networking: NetworkingV1Api;
  readonly namespace: string;
  readonly namespaceId: string;
  readonly checkId: string;
  readonly signal: AbortSignal;
  readonly creationReceipt?: string;
  readonly observeOnce?: true;
  readonly released?: ReleasedGatewayInspection;
  readonly gatewayManifestBase64?: string;
  readonly recordCreation: (receipt: string | null) => Promise<void>;
  readonly beginCreation: () => Promise<void>;
  readonly releaseGate: (pod: V1Pod) => Promise<void>;
  readonly request: <T>(
    operation: () => Promise<T>,
    options?: { readonly mutating?: boolean },
  ) => Promise<T>;
}
const CHECK = "openclaw.dev/version-check";
const GATE = "openclaw.dev/version-isolation";

// A cold image belongs to post-release observation. Waiting for the Job
// controller to admit any Pod is optional and must not monopolize the worker.
export async function checkGatewayPodAdmissionWait(
  jobUid: string,
  elapsedMs: number,
): Promise<void> {
  if (elapsedMs >= 15_000 || (elapsedMs >= 5_000 && (await computeWorkWaiting()))) {
    throw new GatewayPodAdmissionWaitEnded(jobUid);
  }
}

function observedManifestDigest(imageID: string): string | undefined {
  const normalized = imageID.replace(/^(?:docker-pullable|containerd|docker):\/\//u, "");
  return /^(?:[^\s@]+@)?(sha256:[0-9a-f]{64})$/u.exec(normalized)?.[1];
}
const VERSION = /^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$/u;
const COMMAND = [
  "node",
  "--input-type=module",
  "-e",
  'try{const{readFileSync,writeFileSync}=await import("node:fs");let p;try{p=JSON.parse(readFileSync("/app/node_modules/openclaw/package.json","utf8"));}catch{process.exit(2);}if(p===null||typeof p!=="object"||p.name!=="openclaw"||typeof p.version!=="string"||p.version.length>64||!' +
    VERSION +
    '.test(p.version))process.exit(2);try{writeFileSync("/dev/termination-log",p.version);}catch{process.exitCode=3;}}catch{process.exitCode=4;}',
];
function rejectedCreate(error: unknown): boolean {
  const status = numericErrorStatus(error);
  // The SDK discards the body of a CREATE 401; authentication rejected the request.
  if (status === 401) {
    return true;
  }
  if (status !== 403 && status !== 422) {
    return false;
  }
  // client-node returns text for undocumented errors. Never log the response or
  // treat a proxy error, truncated body or ambiguous write as proof of rejection.
  let value = asRecord(error)?.body;
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > 64 * 1024) {
      return false;
    }
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  const body = asRecord(value);
  return (
    body?.apiVersion === "v1" &&
    body.kind === "Status" &&
    body.status === "Failure" &&
    body.code === status &&
    body.reason === (status === 403 ? "Forbidden" : "Invalid")
  );
}

function identity(ctx: ObservationContext) {
  if (!/^ivc_[0-9a-f]{64}$/u.test(ctx.checkId)) {
    throw new ConfigurationFailure("Invalid Gateway package check identity.");
  }
  const name = "version-" + ctx.checkId.slice(4, 44);
  return {
    name,
    labels: {
      [CHECK]: name,
      [NETWORK_PROFILE_LABEL]: "version-inspection",
      "openclaw.dev/namespace": ctx.namespaceId,
    },
    annotations: { [CHECK]: ctx.checkId },
  };
}
function owned(ctx: ObservationContext, job: V1Job): string {
  const { name, labels } = identity(ctx);
  if (
    job.metadata?.name !== name ||
    job.metadata.namespace !== ctx.namespace ||
    !job.metadata.uid ||
    job.metadata.annotations?.[CHECK] !== ctx.checkId ||
    Object.entries(labels).some(([k, v]) => job.metadata?.labels?.[k] !== v)
  ) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_JOB_IDENTITY");
  }
  return job.metadata.uid;
}
async function find(ctx: ObservationContext): Promise<V1Job | undefined> {
  try {
    return await ctx.request(() =>
      ctx.batch.readNamespacedJob({ name: identity(ctx).name, namespace: ctx.namespace }),
    );
  } catch (error) {
    if (numericErrorStatus(error) === 404) {
      return undefined;
    }
    throw error;
  }
}
async function pods(ctx: ObservationContext): Promise<V1Pod[]> {
  const result = await ctx.request(() =>
    ctx.core.listNamespacedPod({
      namespace: ctx.namespace,
      labelSelector: CHECK + "=" + identity(ctx).name,
    }),
  );
  if (
    result.metadata?._continue ||
    result.metadata?.remainingItemCount ||
    !Array.isArray(result.items)
  ) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
  }
  return result.items;
}
function selected(selector: V1LabelSelector | undefined, labels: Record<string, string>): boolean {
  if (!selector) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_ISOLATION");
  }
  if (Object.entries(selector.matchLabels ?? {}).some(([key, value]) => labels[key] !== value)) {
    return false;
  }
  return (selector.matchExpressions ?? []).every(({ key, operator, values }) => {
    const value = labels[key];
    switch (operator) {
      case "In":
        return value !== undefined && (values ?? []).includes(value);
      case "NotIn":
        return value === undefined || !(values ?? []).includes(value);
      case "Exists":
        return value !== undefined;
      case "DoesNotExist":
        return value === undefined;
      default:
        throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_ISOLATION");
    }
  });
}
async function requireIsolation(
  ctx: ObservationContext,
  labels: Record<string, string>,
): Promise<void> {
  const list = await ctx.request(() =>
    ctx.networking.listNamespacedNetworkPolicy({ namespace: ctx.namespace }),
  );
  if (list.metadata?._continue || list.metadata?.remainingItemCount || !Array.isArray(list.items)) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_ISOLATION");
  }
  let ingress = false;
  let egress = false;
  for (const policy of list.items) {
    if (!selected(policy.spec?.podSelector, labels)) {
      continue;
    }
    if ((policy.spec?.ingress?.length ?? 0) > 0 || (policy.spec?.egress?.length ?? 0) > 0) {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_ISOLATION");
    }
    ingress ||= policy.spec?.policyTypes?.includes("Ingress") ?? false;
    egress ||= policy.spec?.policyTypes?.includes("Egress") ?? false;
  }
  if (!ingress || !egress) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_ISOLATION");
  }
}
function verifyPod(ctx: ObservationContext, pod: V1Pod, uid: string, image: string): void {
  const spec = pod.spec;
  const container = spec?.containers[0];
  const refs = pod.metadata?.ownerReferences;
  if (
    pod.metadata?.namespace !== ctx.namespace ||
    pod.metadata.annotations?.[CHECK] !== ctx.checkId ||
    !pod.metadata.uid ||
    refs?.length !== 1 ||
    refs[0]?.uid !== uid ||
    refs[0]?.name !== identity(ctx).name ||
    refs[0]?.kind !== "Job" ||
    refs[0]?.controller !== true ||
    spec?.containers.length !== 1 ||
    (spec.initContainers?.length ?? 0) !== 0 ||
    (spec.ephemeralContainers?.length ?? 0) !== 0 ||
    spec.automountServiceAccountToken !== false ||
    spec.hostNetwork === true ||
    spec.hostPID === true ||
    spec.hostIPC === true ||
    spec.securityContext?.seccompProfile?.type !== "RuntimeDefault" ||
    (container?.securityContext?.seccompProfile !== undefined &&
      container.securityContext.seccompProfile.type !== "RuntimeDefault") ||
    (spec.volumes?.length ?? 0) !== 0 ||
    container?.image !== image ||
    JSON.stringify(container.command) !== JSON.stringify(COMMAND) ||
    (container.args?.length ?? 0) !== 0 ||
    container.lifecycle !== undefined ||
    container.startupProbe !== undefined ||
    container.readinessProbe !== undefined ||
    container.livenessProbe !== undefined ||
    (container.env?.length ?? 0) !== 0 ||
    (container.envFrom?.length ?? 0) !== 0 ||
    (container.volumeMounts?.length ?? 0) !== 0 ||
    container.securityContext?.readOnlyRootFilesystem !== true ||
    container.securityContext.allowPrivilegeEscalation !== false ||
    container.securityContext.privileged === true ||
    container.securityContext.runAsNonRoot !== true ||
    container.securityContext.runAsUser !== 1000 ||
    !container.securityContext.capabilities?.drop?.includes("ALL") ||
    (container.securityContext.capabilities.add?.length ?? 0) !== 0
  ) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
  }
}

/** Cleanup is lease-owned and retryable, including after the result expires. */
export async function cleanupGatewayVersion(ctx: InspectionContext): Promise<void | "pending"> {
  if (ctx.released && ctx.creationReceipt !== ctx.released.jobUid) {
    throw new OwnershipFailure("Cleanup Job receipt changed.");
  }
  const job = await find(ctx);
  let receipt = ctx.creationReceipt;
  if (job) {
    const uid = owned(ctx, job);
    if (receipt !== undefined && receipt !== uid) {
      throw new OwnershipFailure("The version Job creation identity changed.");
    }
    await ctx.recordCreation(uid);
    receipt = uid;
    await ctx.request(
      () =>
        ctx.batch.deleteNamespacedJob({
          name: identity(ctx).name,
          namespace: ctx.namespace,
          body: { preconditions: { uid }, propagationPolicy: "Foreground" },
        }),
      { mutating: true },
    );
  }
  const until = Date.now() + 60_000;
  for (;;) {
    ctx.signal.throwIfAborted();
    const remaining = await find(ctx);
    if (remaining && owned(ctx, remaining) !== receipt) {
      throw new OwnershipFailure("The version Job identity changed during cleanup.");
    }
    const children = await pods(ctx);
    for (const pod of children) {
      if (
        (ctx.released && pod.metadata?.uid !== ctx.released.podUid) ||
        pod.metadata?.annotations?.[CHECK] !== ctx.checkId ||
        pod.metadata.namespace !== ctx.namespace ||
        !pod.metadata.ownerReferences?.some(
          (ref) => ref.kind === "Job" && ref.name === identity(ctx).name && ref.uid === receipt,
        )
      ) {
        throw new OwnershipFailure("Refusing an ambiguous Gateway version Pod during cleanup.");
      }
    }
    let releasedPodPresent = false;
    if (ctx.released && !remaining && children.length === 0) {
      // Label selection is not proof that the observed Pod has disappeared.
      try {
        const pod = await ctx.request(() =>
          ctx.core.readNamespacedPod({ name: ctx.released!.podName, namespace: ctx.namespace }),
        );
        if (pod.metadata?.uid !== ctx.released.podUid) {
          throw new OwnershipFailure("Cleanup Pod identity changed.");
        }
        releasedPodPresent = true;
      } catch (error) {
        if (numericErrorStatus(error) !== 404) {
          throw error;
        }
      }
    }
    if (!remaining && children.length === 0 && !releasedPodPresent) {
      if (receipt === undefined) {
        throw new Error("Gateway version creation outcome remains unknown.");
      }
      return;
    }
    if (ctx.observeOnce) {
      return "pending";
    }
    if (Date.now() >= until) {
      throw new Error("Gateway version cleanup is pending.");
    }
    await delay(500, undefined, { signal: ctx.signal });
  }
}

type ObservationContext = Pick<
  InspectionContext,
  "core" | "batch" | "networking" | "namespace" | "namespaceId" | "checkId" | "signal" | "request"
>;

async function releasedResult(
  ctx: ObservationContext,
  pod: V1Pod,
  current: V1Job,
  imageDigest: string,
  configDigest: string,
  until: number,
): Promise<string | undefined> {
  const labels = pod.metadata?.labels;
  if (!labels) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
  }
  await requireIsolation(ctx, labels);
  const status = pod.status?.containerStatuses;
  if (
    status?.some(
      (c) =>
        c.imageID && ![imageDigest, configDigest].includes(observedManifestDigest(c.imageID) ?? ""),
    )
  ) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_IMAGE_IDENTITY");
  }
  const terminated = status?.[0]?.state?.terminated;
  if (terminated) {
    const imageID = status?.[0]?.imageID ?? "";
    const version = terminated.message;
    if (status?.length !== 1 || status[0]?.name !== "measure" || status[0]?.restartCount !== 0) {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_EXIT");
    }
    const observed = observedManifestDigest(imageID);
    if (observed !== imageDigest && observed !== configDigest) {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_IMAGE_IDENTITY");
    }
    if (terminated.exitCode === 2) {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_PACKAGE");
    }
    if (terminated.exitCode !== 0) {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_EXIT");
    }
    // Kubelet can publish termination while the Pod is still Running.
    // Keep polling the same Pod and Job; exit zero alone is not success.
    const phase = pod.status?.phase;
    if (phase !== "Succeeded" && phase !== "Running" && phase !== "Pending") {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_PHASE");
    }
    if (typeof version !== "string" || version.length > 64 || !VERSION.test(version)) {
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_TERMINATION_MESSAGE");
    }
    if (
      phase === "Succeeded" &&
      !current.status?.failed &&
      current.status?.conditions?.some((c) => c.type === "Complete" && c.status === "True")
    ) {
      if (Date.now() >= until) {
        throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_JOB_COMPLETION");
      }
      return version;
    }
  }
  return undefined;
}

export async function observeReleasedGatewayVersion(
  ctx: ObservationContext,
  image: string,
  released: ReleasedGatewayInspection,
): Promise<string | "pending"> {
  requireGatewayVersionCommissioning();
  ctx.signal.throwIfAborted();
  if (Date.now() >= released.deadlineMs) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_JOB_COMPLETION");
  }
  const job = await find(ctx);
  if (
    !job ||
    owned(ctx, job) !== released.jobUid ||
    job.spec?.template.spec?.containers.length !== 1 ||
    job.spec.template.spec.containers[0]?.image !== image ||
    job.metadata?.deletionTimestamp ||
    job.status?.failed
  ) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_JOB_IDENTITY");
  }
  const children = await pods(ctx);
  const pod = children[0];
  if (
    children.length !== 1 ||
    !pod ||
    pod.metadata?.uid !== released.podUid ||
    pod.metadata.name !== released.podName ||
    pod.metadata.deletionTimestamp ||
    (pod.spec?.schedulingGates?.length ?? 0) !== 0
  ) {
    throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
  }
  verifyPod(ctx, pod, released.jobUid, image);
  return (
    (await releasedResult(
      ctx,
      pod,
      job,
      released.imageDigest,
      released.configDigest,
      released.deadlineMs,
    )) ?? "pending"
  );
}

/** Returns no logs or archived data. The worker must verify cleanup before publishing. */
export async function measureGatewayVersion(
  ctx: InspectionContext,
  image: string,
  imageDigest: string,
  nodeSelector: Readonly<Record<string, string>>,
  prepareReleaseForDeferral?: (released: ReleasedGatewayInspection) => Promise<void>,
): Promise<string | ReleasedGatewayInspection> {
  requireGatewayVersionCommissioning();
  let creationAttempted = false;
  try {
    const { name, labels, annotations } = identity(ctx);
    const configDigest = await gatewayPlatformManifest(
      image,
      imageDigest,
      ctx.signal,
      ctx.gatewayManifestBase64,
    ).catch(() => {
      ctx.signal.throwIfAborted();
      throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_MANIFEST");
    });
    await requireIsolation(ctx, labels);
    let job = await find(ctx);
    if (!job) {
      await ctx.beginCreation();
      creationAttempted = true;
      try {
        job = await ctx.request(
          () =>
            ctx.batch.createNamespacedJob({
              namespace: ctx.namespace,
              body: {
                apiVersion: "batch/v1",
                kind: "Job",
                metadata: { name, namespace: ctx.namespace, labels, annotations },
                spec: {
                  backoffLimit: 0,
                  activeDeadlineSeconds: 120,
                  template: {
                    metadata: { labels, annotations },
                    spec: {
                      schedulingGates: [{ name: GATE }],
                      restartPolicy: "Never",
                      automountServiceAccountToken: false,
                      enableServiceLinks: false,
                      nodeSelector: { ...nodeSelector },
                      securityContext: { seccompProfile: { type: "RuntimeDefault" } },
                      containers: [
                        {
                          name: "measure",
                          image,
                          imagePullPolicy: "IfNotPresent",
                          command: COMMAND,
                          terminationMessagePolicy: "File",
                          terminationMessagePath: "/dev/termination-log",
                          securityContext: {
                            runAsNonRoot: true,
                            runAsUser: 1000,
                            readOnlyRootFilesystem: true,
                            allowPrivilegeEscalation: false,
                            capabilities: { drop: ["ALL"] },
                          },
                          resources: {
                            requests: { cpu: "100m", memory: "64Mi" },
                            limits: { cpu: "500m", memory: "128Mi" },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
          { mutating: true },
        );
      } catch (error) {
        if (rejectedCreate(error)) {
          await ctx.recordCreation(null);
        }
        throw error;
      }
    }
    const uid = owned(ctx, job);
    creationAttempted = true;
    await ctx.recordCreation(uid);
    const admissionStart = performance.now();
    const until = Date.now() + 150_000;
    let releasedUID: string | undefined;
    for (;;) {
      ctx.signal.throwIfAborted();
      const current = await find(ctx);
      if (!current || owned(ctx, current) !== uid) {
        throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_JOB_IDENTITY");
      }
      const children = await pods(ctx);
      if (children.length > 1) {
        throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
      }
      const pod = children[0];
      if (pod) {
        verifyPod(ctx, pod, uid, image);
        const labels = pod.metadata?.labels;
        if (!labels) {
          throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
        }
        if (releasedUID === undefined) {
          if (
            pod.spec?.schedulingGates?.length !== 1 ||
            pod.spec.schedulingGates[0]?.name !== GATE ||
            (pod.spec.nodeName ?? "") !== "" ||
            pod.status?.containerStatuses?.length
          ) {
            throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_ISOLATION");
          }
          await requireIsolation(ctx, labels);
          const podUid = pod.metadata!.uid!;
          const podName = pod.metadata?.name;
          if (!podName) {
            throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
          }
          const checkpoint = {
            jobUid: uid,
            podUid,
            podName,
            imageDigest,
            configDigest,
            deadlineMs: until,
          };
          await prepareReleaseForDeferral?.(checkpoint);
          await ctx.releaseGate(pod);
          releasedUID = podUid;
          if (prepareReleaseForDeferral) {
            return checkpoint;
          }
          continue;
        }
        if (pod.metadata!.uid !== releasedUID || (pod.spec?.schedulingGates?.length ?? 0) !== 0) {
          throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_POD_IDENTITY");
        }
        const observed = await releasedResult(ctx, pod, current, imageDigest, configDigest, until);
        if (observed !== undefined) {
          return observed;
        }
      }
      if (!pod && releasedUID === undefined) {
        await checkGatewayPodAdmissionWait(uid, performance.now() - admissionStart);
      }
      if (current.status?.failed || Date.now() >= until) {
        throw new GatewayVersionEvidenceFailure("GATEWAY_VERSION_JOB_COMPLETION");
      }
      await delay(500, undefined, { signal: ctx.signal });
    }
  } catch (error) {
    if (!creationAttempted) {
      await ctx.recordCreation(null);
    }
    throw error;
  }
}
