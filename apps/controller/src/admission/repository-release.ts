import { AsyncLocalStorage } from "node:async_hooks";

// Only the staged repository release carries this callback. SDK discovery and
// authentication happen before the transports re-enter it for the actual send.
type RepositoryReleaseFence = <T>(send: () => Promise<T>) => Promise<T>;
const repositoryRelease = new AsyncLocalStorage<RepositoryReleaseFence>();

export function withRepositoryTransportFence<T>(
  fence: RepositoryReleaseFence,
  prepare: () => Promise<T>,
): Promise<T> {
  return repositoryRelease.run(fence, prepare);
}

export function dispatchRepositoryTransport<T>(send: () => Promise<T>): Promise<T> {
  const fence = repositoryRelease.getStore();
  // IAM and the transport itself must not recursively use the same fence.
  return fence ? repositoryRelease.exit(() => fence(send)) : send();
}

// Preserve the Box owner's synchronous expiry/version check at the final send,
// after the Kubernetes SDK has finished discovery, authentication and admission.
export function withRepositoryTransportCheck<T>(
  check: () => void,
  prepare: () => Promise<T>,
): Promise<T> {
  const fence = repositoryRelease.getStore();
  if (!fence) {
    return prepare();
  }
  return repositoryRelease.run(
    (send) =>
      fence(() => {
        check();
        return send();
      }),
    prepare,
  );
}
