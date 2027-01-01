import { ApiException, KubernetesObjectApi, type KubernetesObject } from "@kubernetes/client-node";
import type {
  CredentialDeploymentContext,
  SandboxHarnessContext,
  SandboxNamespaceContext,
  SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "@openclaw-enterprise/occ";
import { asRecord, sha256Hex } from "@openclaw-enterprise/utils";
import { withComputeAbortSignal } from "../../compute/operation-context.ts";

export const MANAGED = "openclaw.dev/strands-box";
export const OWNER = "openclaw.dev/namespace";
export const AGENT = "openclaw.dev/agent";
export const REVISION = "openclaw.dev/revision";
export const HASH = "openclaw.dev/strands-box-input-sha256";
// Changing this Pod annotation is a Pod update event, as for Compute's workspace
// node setup: the kubelet syncs the Pod and projects an optional volume created
// after Pod start at once instead of on its periodic resync (about 1 min).
export const PROJECTION_ANNOTATION = "openclaw.dev/strands-box-projection";

export type ExecutionContext = SandboxNamespaceContext &
  Pick<CredentialDeploymentContext, "revision" | "dispatchStagedWrite">;

export type RevisionScope = Pick<SandboxHarnessContext, "revision"> & {
  readonly namespace: Pick<SandboxNamespaceContext["namespace"], "id" | "name">;
};

export function isPodUid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/u.test(value);
}

export function resourceName(namespaceId: string, agentId: string, revisionId: string): string {
  return `strands-${sha256Hex(JSON.stringify([namespaceId, agentId, revisionId]), 32)}`;
}

export function harnessResourceRef(driverId: string, context: RevisionScope): SandboxResourceRef {
  if (
    context.revision.namespaceId !== context.namespace.id ||
    context.revision.sandboxDriverId !== driverId
  ) {
    throw new Error("Strands Box revision ownership does not match.");
  }
  return {
    namespaceName: context.namespace.name,
    resourceName: resourceName(context.namespace.id, context.revision.agentId, context.revision.id),
    agentId: context.revision.agentId,
    revisionId: context.revision.id,
  };
}

export function revisionLabels(
  driverId: string,
  context: RevisionScope,
): Readonly<Record<string, string>> {
  return {
    [MANAGED]: sha256Hex(driverId, 20),
    [OWNER]: context.namespace.id,
    [AGENT]: context.revision.agentId,
    [REVISION]: context.revision.id,
    "openclaw.dev/workload-role": "agent",
  };
}

export function owned(resource: KubernetesObject, namespaceId: string, driverId: string): void {
  const labels = resource.metadata?.labels;
  if (
    labels?.[MANAGED] !== sha256Hex(driverId, 20) ||
    labels?.[OWNER] !== namespaceId ||
    !labels?.[AGENT] ||
    !labels?.[REVISION]
  ) {
    throw new Error("Strands Box resource ownership does not match the requested scope.");
  }
  const expected = resourceName(namespaceId, labels[AGENT], labels[REVISION]);
  if (
    resource.metadata?.name !== expected &&
    !(resource.kind === "Service" && resource.metadata?.name === `${expected}-status`) &&
    !(
      resource.kind === "Secret" &&
      [`${expected}-material`, `${expected}-refresh`].includes(resource.metadata?.name ?? "")
    ) &&
    !(
      resource.kind === "ConfigMap" &&
      [`${expected}-listener`, `${expected}-release`].includes(resource.metadata?.name ?? "")
    )
  ) {
    throw new Error("Strands Box resource ownership does not match the requested scope.");
  }
}

type ClientContext = Pick<SandboxNamespaceContext, "kubernetes" | "signal">;

export function api(context: ClientContext): KubernetesObjectApi {
  if (!(context.kubernetes instanceof KubernetesObjectApi)) {
    throw new Error("Strands Box requires Compute's Kubernetes object client.");
  }
  context.signal.throwIfAborted();
  return context.kubernetes;
}

export function missing(error: unknown): boolean {
  const value = asRecord(error);
  return [value?.code, value?.statusCode, asRecord(value?.response)?.statusCode].includes(404);
}

export async function namespaceIsAbsent(context: SandboxNamespaceContext): Promise<boolean> {
  const name = context.namespace.name;
  try {
    await api(context).read({ apiVersion: "v1", kind: "Namespace", metadata: { name } });
    return false;
  } catch (error) {
    if (!(error instanceof ApiException) || error.code !== 404) {
      throw error;
    }
    let status: Record<string, unknown> | undefined;
    try {
      status = asRecord(typeof error.body === "string" ? JSON.parse(error.body) : error.body);
    } catch {
      return false;
    }
    const details = asRecord(status?.details);
    return (
      status?.apiVersion === "v1" &&
      status.kind === "Status" &&
      status.status === "Failure" &&
      status.code === 404 &&
      status.reason === "NotFound" &&
      details?.kind === "namespaces" &&
      (details.group === undefined || details.group === "") &&
      details.name === name
    );
  }
}

export async function read(
  context: ClientContext,
  ref: KubernetesObject,
): Promise<KubernetesObject | undefined> {
  try {
    if (!ref.metadata?.name || !ref.apiVersion || !ref.kind) {
      throw new Error("Invalid resource reference.");
    }
    return await api(context).read({
      apiVersion: ref.apiVersion,
      kind: ref.kind,
      metadata: {
        name: ref.metadata.name,
        ...(ref.metadata.namespace ? { namespace: ref.metadata.namespace } : {}),
      },
    });
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
}

export async function listRevisionResources(
  client: KubernetesObjectApi,
  kind: "Pod" | "Deployment",
  namespace: string,
  labels: Readonly<Record<string, string>>,
  signal: AbortSignal,
) {
  const selector = Object.entries(labels)
    .map(([key, value]) => key + "=" + value)
    .join(",");
  const result = await withComputeAbortSignal(signal, () =>
    client.list(
      kind === "Pod" ? "v1" : "apps/v1",
      kind,
      namespace,
      undefined,
      undefined,
      undefined,
      undefined,
      selector,
    ),
  );
  signal.throwIfAborted();
  const metadata = asRecord(result.metadata);
  if (!Array.isArray(result.items) || metadata?.continue || metadata?._continue) {
    throw new DependencyUnavailableError("Incomplete Strands Box revision resources.");
  }
  return result.items;
}
