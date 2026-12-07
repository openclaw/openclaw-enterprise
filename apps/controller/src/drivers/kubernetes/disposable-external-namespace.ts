import type { CoreV1Api, V1Namespace } from "@kubernetes/client-node";
import { OwnershipFailure } from "../compute/kubernetes/failures.ts";

/** Internal, development-only binding for one operator-owned test Namespace. */
export class DisposableExternalNamespace {
  readonly name: string;
  private readonly uid: string;
  private readonly owner: string;
  constructor(name: string, uid: string, owner: string) {
    if (
      !/^oce-as-test-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(name) ||
      !uid ||
      !/^[a-f0-9]{32}$/u.test(owner)
    ) {
      throw new Error(
        "Agent Sandbox requires an exact disposable tenant Namespace name, UID and owner marker.",
      );
    }
    this.name = name;
    this.uid = uid;
    this.owner = owner;
  }

  verify(
    namespace: V1Namespace,
    namespaceId?: string,
    allowUnclaimed = false,
  ): { name: string; external: true } {
    const metadata = namespace.metadata;
    const labels = metadata?.labels;
    const annotations = metadata?.annotations;
    if (
      metadata?.name !== this.name ||
      metadata.uid !== this.uid ||
      metadata.deletionTimestamp ||
      namespace.status?.phase !== "Active" ||
      labels?.["testing.openclaw.dev/disposable-owner"] !== this.owner ||
      annotations?.["openclaw.dev/namespace-lifecycle"] !== "external" ||
      ["enforce", "audit", "warn"].some(
        (mode) => labels?.[`pod-security.kubernetes.io/${mode}`] !== "restricted",
      )
    ) {
      throw new OwnershipFailure(
        "The disposable tenant Namespace identity or restricted policy does not match.",
      );
    }
    const tenant = labels?.["openclaw.dev/namespace"];
    const gateway = labels?.["openclaw.dev/gateway-namespace"];
    const annotation = annotations["openclaw.dev/namespace-id"];
    if (
      tenant === undefined &&
      gateway === undefined &&
      annotation === undefined &&
      allowUnclaimed
    ) {
      return { name: this.name, external: true };
    }
    if (
      !tenant ||
      tenant !== gateway ||
      tenant !== annotation ||
      (namespaceId !== undefined && tenant !== namespaceId)
    ) {
      throw new OwnershipFailure(
        "The disposable tenant Namespace has conflicting or split-layout ownership.",
      );
    }
    return { name: this.name, external: true };
  }

  async read(client: CoreV1Api, namespaceId: string): Promise<{ name: string; external: true }> {
    return this.verify(await client.readNamespace({ name: this.name }), namespaceId);
  }

  async readForAdoption(
    client: CoreV1Api,
    namespaceId?: string,
  ): Promise<{ name: string; external: true }> {
    return this.verify(await client.readNamespace({ name: this.name }), namespaceId, true);
  }
}
