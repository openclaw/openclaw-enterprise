import {
  pathCovered,
  type ConnectionTemplateVersion,
  type StoredCredentialSource as CredentialSource,
  type PluginDeploymentNetworkRequirement,
  type PluginDesiredSelection,
  type OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import type { ManagedCliInstall, ManagedCredentialSlot } from "../managed-catalog.ts";
import {
  googleCatalog,
  googleDiscoveryRoutes,
  googleRouteCandidates,
  googleSourcePathMatches,
} from "./operations.ts";

const googleDiscovery = googleDiscoveryRoutes().map(({ host, path }) => ({
  host,
  path,
  method: "GET",
}));

const googleActions = Object.entries(googleCatalog.operations).flatMap(([id, operation]) => {
  const { origin, method } = operation;
  const host = new URL(origin).hostname;
  // Personal Gmail accounts have a concrete `me` resource.
  const path =
    host === "gmail.googleapis.com" ? operation.path.replaceAll("{userId}", "me") : operation.path;
  if (path.includes("{")) {
    // TODO(operation-specific HTTP matching): support parameterized operations when the
    // selected delivery path can enforce their complete method and path.
    return [];
  }
  if (
    origin !== `https://${host}` ||
    googleDiscovery.some(
      (route) => route.host === host && googleSourcePathMatches(path, route.path),
    )
  ) {
    throw new Error("Google action endpoints must be HTTPS and separate from public discovery.");
  }
  const candidates = googleRouteCandidates(origin, method, path);
  if (
    !candidates.some((candidate) => candidate.id === id) ||
    candidates.some((candidate) => !candidate.id || !candidate.supported)
  ) {
    return [];
  }
  return [{ host, method, path }];
});

function googleNetworks(
  install: ManagedCliInstall,
  purpose: "action" | "discovery",
): PluginDeploymentNetworkRequirement[] {
  const routes = purpose === "action" ? googleActions : googleDiscovery;
  const rules = new Map<string, PluginDeploymentNetworkRequirement>();
  for (const { host, method, path } of routes) {
    const id = `${purpose}:${host}:${method}:${path}`;
    rules.set(id, {
      id,
      toolId: install.executable,
      purpose: "invocation",
      match: {
        binary: install.binaryPath,
        host,
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method, path },
      },
    });
  }
  return [...rules.values()];
}

/** Google scopes and routes are connector semantics, independent of catalog presentation. */
export const googleWorkspaceCredentialPolicy = {
  workerEnvironmentNames: [] as readonly string[],
  packageName: "oce-google-workspace",
  selectionKeys: [] as readonly string[],
  validateSelection(_selection: PluginDesiredSelection) {},
  validateConfiguration(
    _selection: PluginDesiredSelection,
    _configuration: Readonly<OpenClawConfigurationDocument>,
  ) {},
  deploymentNetworks(install: ManagedCliInstall, _selection: PluginDesiredSelection) {
    return {
      networkOnly: googleNetworks(install, "discovery"),
      credential: googleNetworks(install, "action"),
    };
  },
  accepts(
    slot: ManagedCredentialSlot,
    source: CredentialSource,
    template?: ConnectionTemplateVersion,
    _selection?: PluginDesiredSelection,
  ): boolean {
    if (slot.delivery.presentation !== "bearer" || !("issuer" in slot)) {
      return false;
    }
    return (
      source.ownerCapability === "token_service" &&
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
      template.destinations.some(
        ({ host, port, path }) =>
          port === 443 &&
          googleActions.some((route) => route.host === host && pathCovered(route.path, path)),
      )
    );
  },
};
