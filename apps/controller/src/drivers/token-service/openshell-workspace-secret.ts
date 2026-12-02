import { isDeepStrictEqual } from "node:util";

import { DependencyUnavailableError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { sha256Hex } from "@openclaw-enterprise/utils";

import type {
  OpenShellGatewayClient,
  OpenShellSecretClient,
  OpenShellWorkspaceSecret,
} from "../sandbox/openshell-gateway-client.ts";

/** OpenShell counts encoded bytes. Preserve the value exactly, including PEM line breaks. */
export function isWorkspaceSecretValue(value: string): boolean {
  return value.length > 0 && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 8192;
}

function requireSecretManagement(
  client: OpenShellGatewayClient,
): asserts client is OpenShellGatewayClient & Omit<OpenShellSecretClient, "revealSecret"> {
  if (!client.createSecret || !client.getSecret || !client.updateSecret || !client.deleteSecret) {
    throw new DependencyUnavailableError(
      "The Gateway does not support Workspace Secret management.",
    );
  }
}

export async function workspaceSecrets(
  client: OpenShellGatewayClient,
  workspace: string,
  signal: AbortSignal,
) {
  requireSecretManagement(client);
  if (!client.hasNoWorkspaceMembers) {
    throw new DependencyUnavailableError("The Gateway cannot check Workspace membership.");
  }
  if (!(await client.hasNoWorkspaceMembers(workspace, signal))) {
    throw new ResourceStateConflictError(
      "Native Secret custody requires a Workspace with no explicit members.",
    );
  }
  return client;
}

export function secretEndpointDigest(endpoints: readonly string[]): string {
  return sha256Hex(JSON.stringify(endpoints));
}

export function requireMatchingSecret(
  placed: {
    readonly workspace: string;
    readonly name: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly endpoints: string;
  },
  secret: OpenShellWorkspaceSecret | undefined,
  expectedId?: string,
) {
  if (
    !secret ||
    (expectedId && secret.id !== expectedId) ||
    secret.workspace !== placed.workspace ||
    secret.name !== placed.name ||
    !isDeepStrictEqual(secret.labels, placed.labels) ||
    secretEndpointDigest(secret.allowedEndpoints) !== placed.endpoints
  ) {
    throw new ResourceStateConflictError(
      "The Workspace Secret no longer matches its registration.",
    );
  }
  return secret;
}
