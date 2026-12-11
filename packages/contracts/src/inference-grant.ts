import type {
  ConnectionEndpoint,
  ConnectionTemplateVersion,
  StandardHttpMethod,
} from "./connection-templates.ts";
import type { CredentialClient, InferenceClient } from "./credential-clients.ts";
import { inferenceIssuers } from "./inference-issuers.ts";

/** An exact HTTPS request. Queries, redirects and method overrides are forbidden. */
interface InferenceDestination extends Omit<ConnectionEndpoint, "methods"> {
  readonly method: StandardHttpMethod;
}

export interface InferenceTemplateValues {
  readonly mode: "inference";
  readonly credentialClientId: string;
  readonly scope: string;
  readonly destinations: readonly InferenceDestination[];
}

export interface InferenceTemplateVersion extends InferenceTemplateValues {
  readonly templateId: string;
  readonly version: number;
  readonly createdAt: string;
}

export interface InferenceGrantRequest {
  readonly namespaceId: string;
  readonly credentialClientId: string;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly scope: string;
}

export interface InferenceGrant extends InferenceGrantRequest {
  readonly issuerProfile: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly tokenUrl: string;
  readonly tokenEndpointAuthMethod: InferenceClient["tokenEndpointAuthMethod"];
  readonly resource: string;
  readonly destination: InferenceDestination;
}

const azureDatabricksResource = "2ff814a6-3304-4ab8-85cb-cd0e6f879c1d";

function approvedResource(
  client: InferenceClient,
  scope: string,
  destination: InferenceDestination,
): string | undefined {
  if (
    client.issuerProfile === "entra-public-cloud" &&
    client.tokenEndpointAuthMethod === "client_secret_post" &&
    scope === `${azureDatabricksResource}/.default` &&
    typeof destination.host === "string" &&
    /^adb-[0-9]{1,59}\.[0-9]{1,63}\.azuredatabricks\.net$/.test(destination.host) &&
    destination.port === 443 &&
    destination.method === "POST" &&
    destination.path === "/ai-gateway/codex/v1/responses"
  ) {
    return azureDatabricksResource;
  }
  return undefined;
}

/** Resolve only from the saved Client and current Template. Compare the full grant on reuse. */
export function resolveInferenceGrant(
  request: InferenceGrantRequest,
  client: CredentialClient,
  template: {
    readonly id: string;
    readonly namespaceId?: string;
    readonly current: ConnectionTemplateVersion | InferenceTemplateVersion;
  },
): InferenceGrant | undefined {
  const { namespaceId, credentialClientId, templateId, templateVersion, scope } = request;
  const { current } = template;
  if (
    !namespaceId ||
    !credentialClientId ||
    !templateId ||
    !Number.isSafeInteger(templateVersion) ||
    templateVersion < 1 ||
    client.kind !== "oauth2-client-credentials" ||
    client.id !== credentialClientId ||
    client.namespaceId !== namespaceId ||
    !inferenceIssuers.matches(client) ||
    template.namespaceId !== namespaceId ||
    template.id !== templateId ||
    current.mode !== "inference" ||
    current.templateId !== templateId ||
    current.version !== templateVersion ||
    current.credentialClientId !== credentialClientId ||
    current.scope !== scope ||
    !Array.isArray(current.destinations) ||
    current.destinations.length !== 1
  ) {
    return undefined;
  }

  const saved: InferenceDestination | undefined = current.destinations[0];
  const tokenUrl = client.allowedTokenUrls[0];
  if (!saved || !tokenUrl) {
    return undefined;
  }
  const { host, port, method, path, ...overrides } = saved;
  const destination = { host, port, method, path };
  const resource = approvedResource(client, scope, destination);
  if (!resource || Object.keys(overrides).length > 0) {
    return undefined;
  }
  return {
    namespaceId,
    credentialClientId,
    templateId,
    templateVersion,
    scope,
    issuerProfile: client.issuerProfile,
    issuer: client.issuer,
    clientId: client.clientId,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    tokenUrl,
    resource,
    destination,
  };
}
