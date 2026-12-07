import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { KubernetesAuthentication } from "../drivers/kubernetes/authentication.ts";
import { createKubernetesClientConfiguration } from "../drivers/kubernetes/client.ts";

/** Read-only admission for the disposable Agent Sandbox experiment. */
export async function verifyAgentSandboxCluster(
  authentications: readonly KubernetesAuthentication[],
  namespace: string,
  namespaceUid: string | undefined,
  owner: string | undefined,
): Promise<Awaited<ReturnType<typeof createKubernetesClientConfiguration>>> {
  const auth = authentications[0];
  if (
    !auth ||
    auth.mode !== "kubeconfig" ||
    !isAbsolute(auth.kubeconfigPath) ||
    !/^k3d-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(auth.context) ||
    authentications.length !== 3 ||
    authentications.some((candidate) => !isDeepStrictEqual(candidate, auth))
  ) {
    throw new Error(
      "Agent Sandbox requires one explicit k3d kubeconfig and context for all Kubernetes Drivers.",
    );
  }
  if (!namespaceUid || !owner || !/^[a-f0-9]{32}$/u.test(owner)) {
    throw new Error(
      "Agent Sandbox requires the disposable fixture Namespace UID and owner marker.",
    );
  }
  const resolved = await createKubernetesClientConfiguration(auth, (message) => new Error(message));
  const { sdk, clientConfiguration, server, kubeConfig } = resolved;
  const cluster = kubeConfig.getCurrentCluster();
  const user = kubeConfig.getCurrentUser();
  if (
    !cluster ||
    !user ||
    cluster.proxyUrl ||
    cluster.tlsServerName ||
    cluster.skipTLSVerify ||
    cluster.caFile ||
    !cluster.caData ||
    user.certFile ||
    user.keyFile ||
    user.exec ||
    user.authProvider ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
  ) {
    throw new Error(
      "Agent Sandbox requires embedded Kubernetes trust and credentials without a proxy or credential plugin.",
    );
  }
  const match = /^https:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/u.exec(server);
  if (!match || Number(match[1]) > 65535) {
    throw new Error(
      "Agent Sandbox requires an HTTPS loopback Kubernetes server with an explicit port.",
    );
  }
  const observed = await new sdk.CoreV1Api(clientConfiguration).readNamespace({ name: namespace });
  if (
    observed.metadata?.uid !== namespaceUid ||
    observed.metadata?.labels?.["testing.openclaw.dev/disposable-owner"] !== owner
  ) {
    throw new Error(
      "Agent Sandbox fixture Namespace UID or disposable owner marker does not match.",
    );
  }
  return resolved;
}
