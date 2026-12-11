import { isDeepStrictEqual } from "node:util";

import type {
  CredentialRefreshStatus,
  CredentialSource,
  OAuthConnectionRegistration,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import {
  GITHUB_APP_INSTALLATION_STRATEGY,
  OAUTH2_REFRESH_TOKEN_STRATEGY,
  type OpenShellGatewayClient,
  type OpenShellProfileCredentialRefresh,
  type OpenShellProviderRefreshConfig,
  type OpenShellRefreshClient,
  type OpenShellRefreshStrategy,
  type OpenShellRefreshStatus,
  type OpenShellStoredProviderProfile,
} from "../../../backends/openshell/gateway-client.ts";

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

export function oauthRefresh(
  registration: OAuthConnectionRegistration,
  refreshToken: string,
  secretName?: string,
): OpenShellProviderRefreshConfig {
  if (registration.resources && registration.resources.length !== 1) {
    throw new ResourceStateConflictError(
      "Native OpenShell renewal requires separate MCP connections.",
    );
  }
  const resource = registration.resources?.[0] ?? registration.resource;
  const confidential = registration.tokenEndpointAuthMethod !== "none";
  if (confidential !== (secretName !== undefined)) {
    throw new ResourceStateConflictError("The OAuth Client does not match the registered secret.");
  }
  // TODO: Verify redirect refusal for public refresh on the next Gateway upgrade.
  // For MCP, adopt the IP policy tracked at https://github.com/ai-openshell/openshell/issues/6248.
  return {
    strategy: OAUTH2_REFRESH_TOKEN_STRATEGY,
    tokenUrl: registration.tokenUrl,
    inputs: {
      parameters: {
        client_id: registration.clientId,
        token_endpoint_auth_method: registration.tokenEndpointAuthMethod,
        ...(resource && { resource }),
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
    ...(refresh.scopes && { scopes: refresh.scopes }),
    material: [
      ...Object.keys(parameters).map((name) => ({ name, required: true, secret: false })),
      ...secretNames.map((name) => ({ name, required: true, secret: true })),
    ],
  };
}

// Credential names identify outputs. Different grants can produce the same output.
export const renewalStrategies = {
  "github-app-installation": GITHUB_APP_INSTALLATION_STRATEGY,
  "oauth2-refresh-token": OAUTH2_REFRESH_TOKEN_STRATEGY,
} satisfies Record<Exclude<CredentialSource["type"], "static">, OpenShellRefreshStrategy>;

export interface RenewalCredential {
  readonly key: string;
  readonly strategy: OpenShellRefreshStrategy;
}

export function checkRenewableProfile(
  stored: OpenShellStoredProviderProfile,
  { key, strategy }: RenewalCredential,
  expected?: OpenShellProviderRefreshConfig,
) {
  const definition = stored.definition;
  const credentials = Array.isArray(definition?.credentials) ? definition.credentials : [];
  const credential = asRecord(credentials[0]);
  const refresh = asRecord(credential?.refresh);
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
    refresh?.strategy !== strategy ||
    (expected &&
      (expected.strategy !== strategy ||
        refresh.token_url !== expected.tokenUrl ||
        !isDeepStrictEqual(refresh.scopes ?? [], expected.scopes ?? [])))
  ) {
    throw new ResourceStateConflictError(
      "The OpenShell account profile no longer matches its Source.",
    );
  }
}

export function nativeRefreshStatus(
  status: OpenShellRefreshStatus | undefined,
  provider: { readonly id: string; readonly name: string },
  { key, strategy }: RenewalCredential,
): CredentialRefreshStatus {
  if (
    !status ||
    status.providerId !== provider.id ||
    status.provider !== provider.name ||
    status.credentialKey !== key ||
    status.strategy !== strategy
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
