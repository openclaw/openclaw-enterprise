import {
  intersectCredentialRequests,
  pathCovered,
  type ConnectionTemplateVersion,
  type StoredCredentialSource as CredentialSource,
  type PluginDeploymentNetworkRequirement,
} from "@openclaw-enterprise/contracts";
import type { ManagedCliInstall, ManagedCredentialSlot } from "../managed-catalog.ts";
import { googleCatalog, googleDiscoveryRoutes } from "./operations.ts";

const googleDiscovery = googleDiscoveryRoutes().map(({ host, path }) => ({
  host,
  path,
  method: "GET",
}));

const googleActions = Object.values(googleCatalog.operations).flatMap(
  ({ origin, method, path }) => {
    const host = new URL(origin).hostname;
    const literal = host === "gmail.googleapis.com" ? path.replaceAll("{userId}", "me") : path;
    if (literal.includes("{")) {
      return [];
    }
    // The Gmail read grant covers the collection and all GET descendants, including
    // attachments. OCC narrows it to the account's Template like any other subtree.
    const messages =
      host === "gmail.googleapis.com" &&
      method === "GET" &&
      literal === "/gmail/v1/users/me/messages";
    const route = messages ? literal + "/**" : literal;
    if (
      origin !== `https://${host}` ||
      googleDiscovery.some(
        (discovery) => discovery.host === host && pathCovered(discovery.path, route),
      )
    ) {
      throw new Error("Google action endpoints must be HTTPS and separate from public discovery.");
    }
    return [{ host, method, path: route }];
  },
);

function googleRequest(
  install: ManagedCliInstall,
  { host, method, path }: { host: string; method: string; path: string },
): PluginDeploymentNetworkRequirement["match"] {
  return {
    binary: install.binaryPath,
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method, path },
  };
}

function googleNetworks(
  install: ManagedCliInstall,
  purpose: "action" | "discovery",
): PluginDeploymentNetworkRequirement[] {
  const routes = purpose === "action" ? googleActions : googleDiscovery;
  const rules = new Map<string, PluginDeploymentNetworkRequirement>();
  for (const route of routes) {
    const id = `${purpose}:${route.host}:${route.method}:${route.path}`;
    rules.set(id, {
      id,
      toolId: install.executable,
      purpose: "invocation",
      match: googleRequest(install, route),
    });
  }
  return [...rules.values()];
}

export const googleWorkspaceCredentialPolicy = {
  packageName: "oce-google-workspace",
  deploymentNetworks(install: ManagedCliInstall) {
    return {
      networkOnly: googleNetworks(install, "discovery"),
      credential: googleNetworks(install, "action"),
    };
  },
  accepts(
    install: ManagedCliInstall,
    slot: ManagedCredentialSlot,
    source: CredentialSource,
    template?: ConnectionTemplateVersion,
  ): boolean {
    return (
      source.ownerCapability === "credential_service" &&
      source.state === "ready" &&
      source.type === "oauth2-refresh-token" &&
      source.consent.kind === "connection_template" &&
      source.consent.revocationRequestedBy === undefined &&
      source.consent.revokedAt === undefined &&
      template !== undefined &&
      template.templateId === source.connectionTemplateId &&
      template.mode === "manual" &&
      template.issuer === slot.issuer &&
      template.tokenUrl === slot.tokenEndpoint &&
      googleActions.some(
        (route) =>
          intersectCredentialRequests([googleRequest(install, route)], template.destinations)
            .length > 0,
      )
    );
  },
};
