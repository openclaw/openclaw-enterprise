import type { Namespace } from "@openclaw-enterprise/contracts";
import { isNonEmptyString } from "@openclaw-enterprise/utils";

import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  OpenShellBackendConfigurationFailure,
  adoptedPlacementTooLong,
  openShellWorkspaceName,
  ownedOpenShellWorkspace,
} from "./backend.ts";
import type { OpenShellGatewayClient, OpenShellWorkspaceResponse } from "./gateway-client.ts";
import {
  OpenShellGatewayUnavailableError,
  OpenShellWorkspaceAlreadyExistsError,
  namespaceIdentityRefusal,
} from "./gateway-errors.ts";

/** Pin the exact cleanup target without binding it to the management or operator certificate. */
export async function workspaceCleanupIdentity(
  owner: "sandbox" | "token_service",
  backendId: string,
  resolve: () => Promise<{
    readonly namespace: Readonly<Namespace>;
    readonly gateway: { readonly store: string } | { readonly endpoint: string };
  }>,
) {
  try {
    const { namespace, gateway } = await resolve();
    return JSON.stringify([owner, backendId, namespace.name, gateway]);
  } catch (error) {
    const reason = namespaceIdentityRefusal(error);
    if (!reason) {
      throw error;
    }
    return { failure: "permanent" as const, reason };
  }
}

export function workspaceLabels(namespace: Readonly<Namespace>): Readonly<Record<string, string>> {
  if (!isNonEmptyString(namespace.id)) {
    throw new OpenShellBackendConfigurationFailure("OpenShell requires an OCC Namespace ID.");
  }
  return {
    [MANAGED_BY_LABEL]: MANAGED_BY,
    "openclaw.dev/namespace-id": namespace.id,
  };
}

function requireOwnedWorkspace(
  workspace: OpenShellWorkspaceResponse,
  namespace: Readonly<Namespace>,
) {
  const name = openShellWorkspaceName(namespace);
  const owned = ownedOpenShellWorkspace(workspace, name, namespace.id);
  if (!isNonEmptyString(namespace.id) || !owned) {
    throw new OpenShellBackendConfigurationFailure(
      `Refusing OpenShell Workspace ${name} without exact OCC Namespace ownership.`,
    );
  }
  return owned;
}

export function verifyActiveWorkspace(
  workspace: OpenShellWorkspaceResponse,
  namespace: Readonly<Namespace>,
) {
  if (!requireOwnedWorkspace(workspace, namespace).active) {
    throw new OpenShellBackendConfigurationFailure(
      `OpenShell Workspace ${workspace.name} is not active.`,
    );
  }
}

export async function ensureOpenShellWorkspace(
  client: OpenShellGatewayClient,
  namespace: Readonly<Namespace>,
  signal: AbortSignal,
) {
  const name = openShellWorkspaceName(namespace);
  await client.health(signal);
  let workspace = await client.getWorkspace(name, signal);
  if (!workspace) {
    try {
      workspace = await client.createWorkspace(name, workspaceLabels(namespace), signal);
    } catch (error) {
      if (!(error instanceof OpenShellWorkspaceAlreadyExistsError)) {
        throw error;
      }
      // Another reconciliation may have won the create. Verify its ownership too.
      workspace = await client.getWorkspace(name, signal);
      if (!workspace) {
        throw new Error("OpenShell Workspace disappeared during creation.", { cause: error });
      }
    }
  }
  verifyActiveWorkspace(workspace, namespace);
}

/** An interrupted delete may leave an owned Workspace terminating. Retry until it is gone. */
export async function removeOpenShellWorkspace(
  client: OpenShellGatewayClient,
  namespace: Readonly<Namespace>,
  signal: AbortSignal,
  options: {
    readonly beforeDelete?: (name: string) => Promise<void>;
    readonly namespaceOwnsGateway?: boolean;
  } = {},
): Promise<boolean> {
  if (adoptedPlacementTooLong(namespace)) {
    return true;
  }
  const name = openShellWorkspaceName(namespace);
  let workspace;
  try {
    workspace = await client.getWorkspace(name, signal);
  } catch (error) {
    signal.throwIfAborted();
    // Only a Namespace-owned Gateway loses its entire store with Compute teardown.
    if (options.namespaceOwnsGateway && error instanceof OpenShellGatewayUnavailableError) {
      return true;
    }
    throw error;
  }
  if (!workspace) {
    return true;
  }
  requireOwnedWorkspace(workspace, namespace);
  await options.beforeDelete?.(name);
  await client.deleteWorkspace(name, signal);
  return (await client.getWorkspace(name, signal)) === undefined;
}
