import { isDeepStrictEqual } from "node:util";
import type { GitHubAppInstallation, TokenServiceDriver } from "@openclaw-enterprise/contracts";
import { clientRegistration } from "./credential-client-instance.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { GitHubDiscoveryUnavailableError, ResourceStateConflictError } from "./errors.ts";
import { changed, requireLiveClient, type LiveClient } from "./github-discovery.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

type Owner = (instance?: string) => TokenServiceDriver;

export function tokenUrls(installations: readonly GitHubAppInstallation[]) {
  return installations.map((item) => item.tokenUrl).sort();
}

function endpointFailure(error: unknown) {
  return error instanceof ResourceStateConflictError
    ? changed()
    : new GitHubDiscoveryUnavailableError("endpoints");
}

/** A timed-out change can still reach the store. Keep its exact target until
 * a successful version change fences off every earlier write. No network calls
 * in this transaction: withdrawal must commit even if the Gateway is down. */
export async function stageEndpoints(
  state: PlatformUnitOfWork,
  client: LiveClient,
  pending: readonly string[],
) {
  const endpoints = client.endpointState;
  if (!endpoints || isDeepStrictEqual(endpoints.pending, pending)) {
    return;
  }
  const superseded = (endpoints.superseded ?? []).filter(
    (urls) => !isDeepStrictEqual(urls, pending),
  );
  if (endpoints.pending) {
    superseded.push(endpoints.pending);
  }
  await state.credentialClients.setGitHubEndpointState(client.id, {
    ...endpoints,
    pending,
    superseded,
  });
}

/** The caller holds the Client lock. Publish the receipt in the same transaction
 * as any additions. A rollback leaves the exact attempted set available for recovery. */
export async function syncEndpoints(
  state: PlatformUnitOfWork,
  client: LiveClient,
  owner: Owner,
  signal: AbortSignal,
) {
  const service = owner(client.tokenServiceInstanceId);
  if (
    !service.reconcileClientSecretEndpoints ||
    !client.namespaceId ||
    !client.endpointState?.pending
  ) {
    throw changed();
  }
  // A Provider's refresh configuration survives an endpoint removal. Never
  // restore renewal for an old Source when the same account is approved again.
  const sources = await state.credentialSources.listCredentialSources(client.namespaceId);
  const withdrawn = [];
  for (const source of sources) {
    if (
      source.type !== "github-app-installation" ||
      source.credentialClientId !== client.id ||
      client.installations.some((item) => item.installationId === source.scope.installationId)
    ) {
      continue;
    }
    // An interrupted enrollment may still be configuring renewal. Retire its
    // unused backing resource. Keep referenced Providers available for withdrawal.
    const retire =
      source.state !== "ready" &&
      !(await state.credentialSources.hasReferences(source.namespaceId, source.id));
    withdrawn.push({ source, retire });
    if (source.state === "ready") {
      await state.credentialSources.markCredentialSourceDeleting(source.namespaceId, source.id);
    }
  }
  let confirmed;
  try {
    confirmed = await service.reconcileClientSecretEndpoints(
      clientRegistration(client),
      signal,
      withdrawn,
    );
  } catch (error) {
    throw endpointFailure(error);
  }
  if (!isDeepStrictEqual(confirmed.urls, client.endpointState.pending)) {
    throw changed();
  }
  await state.credentialClients.setGitHubEndpointState(client.id, confirmed);
}

/** Discovery can confirm loss before a later lookup fails. Commit local
 * withdrawal first. A Worker or API failure must not bring a grant back. */
export async function reviewGitHubClient<T>(
  transactions: Pick<ControllerTransactions, "transact">,
  id: string,
  owner: Owner,
  signal: () => AbortSignal,
  work: (state: PlatformUnitOfWork, client: LiveClient) => Promise<T>,
  hold?: (state: PlatformUnitOfWork) => Promise<void>,
) {
  const { result, removed } = await transactions.transact(
    async (state) => {
      await hold?.(state);
      const client = await state.credentialClients.lockForGitHubReview(id);
      requireLiveClient(client);
      const result = await work(state, client);
      if (!client.endpointState) {
        return { result };
      }
      const current = await state.credentialClients.find(id);
      requireLiveClient(current);
      const removed = current.installations.length < client.installations.length;
      if (removed) {
        await stageEndpoints(state, current, tokenUrls(current.installations));
      }
      return { result, removed };
    },
    { readCommitted: true },
  );
  if (removed) {
    await transactions.transact(
      async (state) => {
        const current = await state.credentialClients.lockForGitHubReview(id);
        requireLiveClient(current);
        if (isDeepStrictEqual(current.endpointState?.pending, tokenUrls(current.installations))) {
          await syncEndpoints(state, current, owner, signal());
        }
      },
      { readCommitted: true },
    );
  }
  return result;
}
