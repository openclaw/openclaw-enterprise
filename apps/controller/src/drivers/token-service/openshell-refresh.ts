import { isDeepStrictEqual } from "node:util";

import type {
  CredentialRefreshStatus,
  CredentialSource,
  OAuthConnectionRegistration,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import { openShellSourceCredentialEnvironment } from "../../backends/openshell.ts";
import type {
  OpenShellRefreshClient,
  OpenShellGatewayClient,
  OpenShellProviderProfile,
  OpenShellProviderRefreshConfig,
  OpenShellRefreshStatus,
  OpenShellStoredProviderProfile,
} from "../sandbox/openshell-gateway-client.ts";

function assertRefreshClient(
  client: OpenShellGatewayClient,
): asserts client is OpenShellGatewayClient & OpenShellRefreshClient {
  if (
    !client.configureProviderRefresh ||
    !client.rotateProviderCredential ||
    !client.getProviderRefreshStatus ||
    !client.deleteProviderRefresh
  ) {
    throw new DependencyUnavailableError(
      "The OpenShell Gateway does not support native credential management.",
    );
  }
}
export function custodyClient(client: OpenShellGatewayClient): OpenShellRefreshClient {
  assertRefreshClient(client);
  return client;
}

export function nativeCredentialKey(source: Pick<CredentialSource, "id" | "type">) {
  return source.type === "github-app-installation"
    ? "GITHUB_TOKEN"
    : openShellSourceCredentialEnvironment(source.id);
}

/** The qualified sender binds a Workspace Secret to the exact HTTPS endpoint.
 * It requires direct egress and does not enforce a public-address-only destination. */
export function supportsOpenShellRenewal({
  tokenUrl,
  method,
  requirePublicAddresses,
}: {
  readonly tokenUrl: string;
  readonly method: OAuthConnectionRegistration["tokenEndpointAuthMethod"];
  readonly requirePublicAddresses: boolean;
}) {
  const url = URL.parse(tokenUrl);
  return !requirePublicAddresses && url?.protocol === "https:" && method !== "none";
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
    strategy: "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_REFRESH_TOKEN",
    tokenUrl: registration.tokenUrl,
    material: {
      client_id: registration.clientId,
      token_endpoint_auth_method: registration.tokenEndpointAuthMethod,
      refresh_token: refreshToken,
      ...(registration.resource && { resource: registration.resource }),
    },
    secretMaterialKeys: confidential ? ["refresh_token", "client_secret"] : ["refresh_token"],
    materialSecrets: secretName === undefined ? {} : { client_secret: secretName },
  };
}

export function renewableProfile(
  id: string,
  environment: string,
  annotations: Readonly<Record<string, string>>,
  refresh: OpenShellProviderRefreshConfig,
): OpenShellProviderProfile {
  return {
    id,
    displayName: "OpenClaw Enterprise renewable credential",
    category: "PROVIDER_PROFILE_CATEGORY_OTHER",
    credentials: [
      {
        name: environment,
        envVars: [environment],
        required: true,
        authStyle: "bearer",
        headerName: "authorization",
        refresh: {
          strategy: refresh.strategy,
          tokenUrl: refresh.tokenUrl,
          material: [...Object.keys(refresh.material), ...Object.keys(refresh.materialSecrets)].map(
            (name) => ({
              name,
              required: true,
              secret: refresh.secretMaterialKeys.includes(name),
            }),
          ),
        },
      },
    ],
    endpoints: [],
    binaries: [],
    inferenceCapable: false,
    annotations,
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
  const strategy = "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_REFRESH_TOKEN";
  const key = nativeCredentialKey(source);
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
  const strategy = "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_REFRESH_TOKEN";
  if (
    !status ||
    status.providerId !== providerId ||
    status.provider !== name ||
    status.credentialKey !== nativeCredentialKey(source) ||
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
