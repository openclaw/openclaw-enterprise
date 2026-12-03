import { isDeepStrictEqual } from "node:util";

import type {
  CredentialRefreshStatus,
  CredentialSource,
  OAuthConnectionRegistration,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import { openShellSourceCredentialEnvironment } from "../../backends/openshell.ts";
import {
  OAUTH2_REFRESH_TOKEN_STRATEGY,
  type OpenShellGatewayClient,
  type OpenShellProfileCredentialRefresh,
  type OpenShellProviderRefreshConfig,
  type OpenShellRefreshClient,
  type OpenShellRefreshStatus,
  type OpenShellStoredProviderProfile,
} from "../sandbox/openshell-gateway-client.ts";

export function requireRefreshSupport(
  client: OpenShellGatewayClient,
): asserts client is OpenShellGatewayClient & OpenShellRefreshClient {
  if (
    !client.configureProviderRefresh ||
    !client.rotateProviderCredential ||
    !client.getProviderRefreshStatus
  ) {
    throw new DependencyUnavailableError(
      "The OpenShell Gateway does not support native credential management.",
    );
  }
}

export function supportsOpenShellRenewal({
  tokenUrl,
  method,
  requirePublicAddresses,
}: {
  readonly tokenUrl: string;
  readonly method: OAuthConnectionRegistration["tokenEndpointAuthMethod"];
  readonly requirePublicAddresses: boolean;
}) {
  // OCC currently checks that MCP-discovered token endpoints resolve only to
  // public addresses on each request. The Gateway resolves the host independently.
  if (requirePublicAddresses) {
    return false;
  }
  return URL.parse(tokenUrl)?.protocol === "https:" && method !== "none";
}

export function oauthRefresh(
  registration: OAuthConnectionRegistration,
  refreshToken: string,
  secretName?: string,
): OpenShellProviderRefreshConfig {
  const confidential = registration.tokenEndpointAuthMethod !== "none";
  if (confidential !== (secretName !== undefined)) {
    throw new ResourceStateConflictError("The OAuth Client does not match the registered secret.");
  }
  return {
    strategy: OAUTH2_REFRESH_TOKEN_STRATEGY,
    tokenUrl: registration.tokenUrl,
    inputs: {
      parameters: {
        client_id: registration.clientId,
        token_endpoint_auth_method: registration.tokenEndpointAuthMethod,
        ...(registration.resource && { resource: registration.resource }),
      },
      inlineSecrets: { refresh_token: refreshToken },
      workspaceSecretNames: secretName === undefined ? {} : { client_secret: secretName },
    },
  };
}

/** The profile declares the required inputs. Only ConfigureProviderRefresh receives their values. */
export function refreshDeclaration(
  refresh: OpenShellProviderRefreshConfig,
): OpenShellProfileCredentialRefresh {
  const { parameters, inlineSecrets, workspaceSecretNames } = refresh.inputs;
  const secretNames = [...Object.keys(inlineSecrets), ...Object.keys(workspaceSecretNames)];
  return {
    strategy: refresh.strategy,
    tokenUrl: refresh.tokenUrl,
    material: [
      ...Object.keys(parameters).map((name) => ({ name, required: true, secret: false })),
      ...secretNames.map((name) => ({ name, required: true, secret: true })),
    ],
  };
}

export function checkRenewableProfile(
  stored: OpenShellStoredProviderProfile,
  source: CredentialSource,
  expected?: OpenShellProviderRefreshConfig,
) {
  const definition = stored.definition;
  const credentials = Array.isArray(definition?.credentials) ? definition.credentials : [];
  const credential = asRecord(credentials[0]);
  const refresh = asRecord(credential?.refresh);
  const key = openShellSourceCredentialEnvironment(source.id);
  if (
    !definition ||
    definition.inference_capable === true ||
    ["endpoints", "binaries", "files"].some(
      (k) => Array.isArray(definition[k]) && definition[k].length !== 0,
    ) ||
    credentials.length !== 1 ||
    !credential ||
    credential.name !== key ||
    !isDeepStrictEqual(credential.env_vars, [key]) ||
    !credential.required ||
    credential.auth_style !== "bearer" ||
    credential.header_name !== "authorization" ||
    credential.stable_placeholder === true ||
    refresh?.strategy !== OAUTH2_REFRESH_TOKEN_STRATEGY ||
    (expected && refresh.token_url !== expected.tokenUrl)
  ) {
    throw new ResourceStateConflictError(
      "The OpenShell account profile no longer matches its Source.",
    );
  }
}

export function nativeRefreshStatus(
  status: OpenShellRefreshStatus | undefined,
  source: CredentialSource,
  providerId: string,
  name: string,
): CredentialRefreshStatus {
  if (
    !status ||
    status.providerId !== providerId ||
    status.provider !== name ||
    status.credentialKey !== openShellSourceCredentialEnvironment(source.id) ||
    status.strategy !== OAUTH2_REFRESH_TOKEN_STRATEGY
  ) {
    throw new ResourceStateConflictError(
      "OpenShell returned no matching credential refresh state.",
    );
  }
  const next = status.recoveryAction
    ?.replace("PROVIDER_CREDENTIAL_REFRESH_RECOVERY_ACTION_", "")
    .toLowerCase();
  const recoveryAction =
    next === "retry" ||
    next === "reauthorize" ||
    next === "fix_configuration" ||
    next === "investigate"
      ? next
      : undefined;
  const ready =
    (status.status === "refreshed" || status.status === "configured") &&
    status.expirationTime &&
    Date.parse(status.expirationTime) > Date.now();
  return {
    state: ready ? "ready" : status.failureCode || recoveryAction ? "failed" : "pending",
    ...(status.expirationTime && { expiresAt: status.expirationTime }),
    ...(status.nextRefreshTime && { nextRefreshAt: status.nextRefreshTime }),
    ...(status.lastRefreshTime && { lastRefreshAt: status.lastRefreshTime }),
    ...(status.failureCode && { failureCode: status.failureCode }),
    ...(recoveryAction && { recoveryAction }),
  };
}
