import type {
  CredentialClientSecretInstance,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ResourceStateConflictError, ScopeViolationError } from "./errors.ts";
import type {
  CredentialClientRepository,
  StoredCredentialClient,
} from "./ports/credential-clients.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

export function clientInstance(client: StoredCredentialClient): CredentialClientSecretInstance {
  const tokenServiceInstanceId = client.tokenServiceInstanceId;
  if (!tokenServiceInstanceId) {
    throw new ResourceStateConflictError("This client has no private material.");
  }
  const owner = {
    id: client.id,
    tokenServiceInstanceId,
    ...(client.namespaceId !== undefined && { namespaceId: client.namespaceId }),
    ...(client.registrationRef !== undefined && { registrationRef: client.registrationRef }),
    ...(client.backendRef !== undefined && { backendRef: client.backendRef }),
  };
  return client.kind === "github-app"
    ? { ...owner, kind: client.kind, appId: client.appId }
    : { ...owner, kind: client.kind, issuer: client.issuer };
}

export interface ClientCleanupWarning {
  readonly credentialClientId: string;
  readonly namespaceId?: string;
  readonly reasonCode: "ownership_conflict" | "unconfirmed" | "store_unavailable";
}

type CleanupResult = "observed" | ClientCleanupWarning | undefined;

/** Only OCC identifiers and fixed reasons may reach the Worker. */
function warning(
  client: StoredCredentialClient,
  reasonCode: ClientCleanupWarning["reasonCode"],
): ClientCleanupWarning {
  return {
    credentialClientId: client.id,
    ...(client.namespaceId !== undefined && { namespaceId: client.namespaceId }),
    reasonCode,
  };
}

async function forget(clients: CredentialClientRepository, id: string) {
  if (!(await clients.delete(id))) {
    throw new ResourceStateConflictError("The client is still referenced.");
  }
}

export function createCredentialClientCleanup(
  {
    read,
    transact,
    requireIndependentMutation,
  }: Pick<ControllerTransactions, "read" | "transact" | "requireIndependentMutation">,
  select: (instanceId: string) => TokenServiceDriver,
  timeoutMs: number,
  {
    installationId,
    now,
    timestamp,
  }: { installationId: string; now: () => Date; timestamp: () => string },
) {
  // A lost delete response is safe to retry only after the observed identity
  // has committed. Reacquire the lock and reread the row, since another Worker
  // or Namespace teardown may have taken over in the meantime.
  async function recover(
    work: (state: PlatformUnitOfWork) => Promise<CleanupResult>,
  ): Promise<ClientCleanupWarning | undefined> {
    requireIndependentMutation("Credential client cleanup");
    for (;;) {
      const result = await transact(work);
      if (result !== "observed") {
        return result;
      }
    }
  }

  async function auditCleanup(
    audit: PlatformUnitOfWork["audit"],
    id: string,
    outcome: "success" | "failure",
  ) {
    await audit.append({
      id: `aud_${crypto.randomUUID()}`,
      installationId,
      occurredAt: timestamp(),
      kind: "mutation",
      actorId: "unresolved",
      actor: { unresolved: true },
      source: "occ",
      action: "openclaw.credential_clients.cleanup",
      resource: { kind: "installation", id: installationId },
      outcome,
      ...(outcome === "failure" ? { reasonCode: "CREDENTIAL_CLIENT_CLEANUP_RETRY" } : {}),
      details: { credentialClientId: id },
    });
  }

  async function remove(
    clients: CredentialClientRepository,
    client: StoredCredentialClient,
    mode: "retire" | "cleanup" | "teardown" | "confirm",
    signal: AbortSignal,
  ): Promise<CleanupResult> {
    let observedRef: Readonly<Record<string, string>>;
    try {
      const instance = clientInstance(client);
      const owner = select(instance.tokenServiceInstanceId);
      if (mode === "retire") {
        // Published Clients keep their original receipt. A Driver with a stable
        // address can also use ordinary removal for an interrupted registration.
        await owner.removeClientSecret(instance, signal);
        return;
      }
      if (!client.registrationRef || !owner.recoverClientSecret) {
        return warning(client, "store_unavailable");
      }
      const result = await owner.recoverClientSecret(instance, mode, signal);
      if (result === "removed" || (mode === "teardown" && result === "pending")) {
        return;
      }
      if (result === "pending") {
        return warning(client, "unconfirmed");
      }
      if (!result.observedRef || mode === "confirm" || client.backendRef) {
        return warning(client, "ownership_conflict");
      }
      observedRef = result.observedRef;
    } catch (error) {
      return warning(
        client,
        error instanceof ResourceStateConflictError || error instanceof ScopeViolationError
          ? "ownership_conflict"
          : "store_unavailable",
      );
    }
    await clients.recordOrphan(client.id, observedRef);
    return "observed";
  }

  async function cleanupCredentialClients(): Promise<readonly ClientCleanupWarning[]> {
    const ids = await read((view) => view.credentialClients.listCleanups(32));
    const warnings: ClientCleanupWarning[] = [];
    for (const id of ids) {
      const deferred = await recover(async ({ credentialClients, audit }) => {
        const work = await credentialClients.lockForCleanup(id);
        if (!work) {
          return;
        }
        const mode = work.published || !work.client.registrationRef ? "retire" : "cleanup";
        const blocked = await remove(
          credentialClients,
          work.client,
          mode,
          AbortSignal.timeout(timeoutMs),
        );
        if (blocked === "observed") {
          return blocked;
        }
        if (blocked) {
          await credentialClients.deferCleanup(
            id,
            new Date(now().getTime() + 60_000).toISOString(),
          );
        } else {
          await forget(credentialClients, id);
        }
        await auditCleanup(audit, id, blocked ? "failure" : "success");
        return blocked;
      });
      if (deferred) {
        warnings.push(deferred);
      }
    }
    return warnings;
  }

  async function recoverNamespaceClients(
    namespaceId: string,
    mode: "teardown" | "confirm",
    signal: AbortSignal,
  ) {
    return recover(async ({ credentialClients, audit }) => {
      const clients = await credentialClients.lockNamespaceCleanups(namespaceId);
      let observed = false;
      for (const client of clients) {
        signal.throwIfAborted();
        const blocked = await remove(
          credentialClients,
          client,
          mode,
          AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        );
        if (blocked === "observed") {
          observed = true;
        } else if (blocked) {
          return blocked;
        }
      }
      if (observed) {
        return "observed";
      }
      // An invisible create can outlive its request. Keep every handoff until
      // participant teardown has prevented late writes to the original store.
      if (mode === "confirm") {
        for (const client of clients) {
          await forget(credentialClients, client.id);
          await auditCleanup(audit, client.id, "success");
        }
      }
      return undefined;
    });
  }

  return { cleanupCredentialClients, recoverNamespaceClients };
}
