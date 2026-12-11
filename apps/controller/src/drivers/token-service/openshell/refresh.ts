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
  OAUTH2_CLIENT_CREDENTIALS_STRATEGY,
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

export type RenewalCredential =
  | {
      readonly key: string;
      readonly strategy:
        typeof OAUTH2_REFRESH_TOKEN_STRATEGY | typeof GITHUB_APP_INSTALLATION_STRATEGY;
    }
  | {
      readonly key: string;
      readonly strategy: typeof OAUTH2_CLIENT_CREDENTIALS_STRATEGY;
      /** Resolve the registered Client's reference independently of Gateway status. */
      readonly clientSecretName: string;
    };

function matchesClientSecret(names: Readonly<Record<string, string>>, expected: string) {
  return !!expected?.trim() && isDeepStrictEqual(names, { client_secret: expected });
}

export function checkRenewableProfile(
  stored: OpenShellStoredProviderProfile,
  output: RenewalCredential,
  expected?: OpenShellProviderRefreshConfig,
) {
  const { key, strategy } = output;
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
  if (strategy === OAUTH2_CLIENT_CREDENTIALS_STRATEGY) {
    // The wire profile declares inputs but cannot attest to their configured values.
    const material = Array.isArray(refresh.material)
      ? refresh.material.map((value) => {
          const item = asRecord(value);
          return { name: item?.name, required: item?.required, secret: item?.secret ?? false };
        })
      : [];
    if (
      !expected ||
      !matchesClientSecret(expected.inputs.workspaceSecretNames, output.clientSecretName) ||
      !isDeepStrictEqual(expected.inputs.inlineSecrets, {}) ||
      !expected.scopes?.length ||
      expected.scopes.some((scope) => !scope.trim()) ||
      refresh.max_lifetime !== undefined ||
      refresh.refresh_before !== undefined ||
      !isDeepStrictEqual(material, refreshDeclaration(expected).material)
    ) {
      throw new ResourceStateConflictError(
        "The OpenShell account profile no longer matches its Source.",
      );
    }
  }
}

export function nativeRefreshStatus(
  status: OpenShellRefreshStatus | undefined,
  provider: { readonly id: string; readonly name: string },
  output: RenewalCredential,
): CredentialRefreshStatus {
  const { key, strategy } = output;
  if (
    !status ||
    status.providerId !== provider.id ||
    status.provider !== provider.name ||
    status.credentialKey !== key ||
    status.strategy !== strategy ||
    (strategy === OAUTH2_CLIENT_CREDENTIALS_STRATEGY &&
      !matchesClientSecret(status.workspaceSecretNames, output.clientSecretName))
  ) {
    throw new ResourceStateConflictError(
      "OpenShell returned no matching credential refresh state.",
    );
  }
  let next = status.recoveryAction
    ?.replace("PROVIDER_CREDENTIAL_REFRESH_RECOVERY_ACTION_", "")
    .toLowerCase();
  if (strategy === OAUTH2_CLIENT_CREDENTIALS_STRATEGY && next === "reauthorize") {
    next = "fix_configuration";
  }
  const recoveryAction =
    next === "retry" ||
    next === "reauthorize" ||
    next === "fix_configuration" ||
    next === "investigate"
      ? next
      : undefined;
  const now = Date.now();
  const expires = Date.parse(status.expirationTime ?? "");
  const failed =
    !!status.failureCode ||
    (status.recoveryAction !== undefined &&
      status.recoveryAction !== "PROVIDER_CREDENTIAL_REFRESH_RECOVERY_ACTION_UNSPECIFIED");
  // Only delegated OAuth supplies an initial access token when configuring renewal.
  let ready =
    !failed &&
    expires > now &&
    (status.status === "refreshed" ||
      (strategy === OAUTH2_REFRESH_TOKEN_STRATEGY && status.status === "configured"));
  if (strategy === OAUTH2_CLIENT_CREDENTIALS_STRATEGY) {
    // OpenShell 0.1.11 caps mints at one hour without a profile lifetime override.
    // These timestamps cannot attest to the original issuer response.
    const last = Date.parse(status.lastRefreshTime ?? "");
    ready = ready && last > 0 && last <= now && expires - last <= 60 * 60 * 1000;
  }
  return {
    state: ready ? "ready" : failed ? "failed" : "pending",
    ...(status.expirationTime && { expiresAt: status.expirationTime }),
    ...(status.nextRefreshTime && { nextRefreshAt: status.nextRefreshTime }),
    ...(status.lastRefreshTime && { lastRefreshAt: status.lastRefreshTime }),
    ...(status.failureCode && { failureCode: status.failureCode }),
    ...(recoveryAction && { recoveryAction }),
  };
}
