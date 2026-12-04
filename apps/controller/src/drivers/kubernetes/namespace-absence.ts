import { ApiException, type KubernetesObjectApi } from "@kubernetes/client-node";
import { asRecord } from "@openclaw-enterprise/utils";

/** Confirm a Kubernetes Status names the exact core API namespace we looked up. */
export async function namespaceIsAbsent(
  api: KubernetesObjectApi,
  name: string,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  try {
    await api.read({ apiVersion: "v1", kind: "Namespace", metadata: { name } });
    signal.throwIfAborted();
    return false;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ApiException) || error.code !== 404) {
      throw error;
    }
    let status;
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
