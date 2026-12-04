import { AsyncLocalStorage } from "node:async_hooks";

// Only the staged repository release carries this callback. SDK discovery and
// authentication happen before the transports re-enter it for the actual send.
type RepositoryReleaseFence = <T>(send: () => Promise<T>) => Promise<T>;
const repositoryRelease = new AsyncLocalStorage<RepositoryReleaseFence>();
const preDispatchRefusals = new WeakSet<object>();

function markPreDispatchRefusal(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    preDispatchRefusals.add(error);
  }
}

export function isPreDispatchReleaseRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && preDispatchRefusals.has(error);
}

export async function runRepositoryRelease<T>(
  withRelease: RepositoryReleaseFence | undefined,
  release: () => Promise<T>,
): Promise<T> {
  if (!withRelease) {
    return release();
  }
  let entered = false;
  try {
    return await withRelease(() => {
      entered = true;
      return release();
    });
  } catch (error) {
    if (!entered) {
      markPreDispatchRefusal(error);
    }
    throw error;
  }
}

export function withRepositoryTransportFence<T>(
  fence: RepositoryReleaseFence,
  prepare: () => Promise<T>,
): Promise<T> {
  return repositoryRelease.run(fence, prepare);
}

export async function dispatchRepositoryTransport<T>(send: () => Promise<T>): Promise<T> {
  const fence = repositoryRelease.getStore();
  if (!fence) {
    return send();
  }
  // IAM and the transport itself must not recursively use the same fence.
  let started = false;
  try {
    return await repositoryRelease.exit(() =>
      fence(() => {
        started = true;
        return send();
      }),
    );
  } catch (error) {
    if (!started) {
      markPreDispatchRefusal(error);
    }
    throw error;
  }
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
