import assert from "node:assert/strict";
import {
  OpenShellProviderAlreadyExistsError,
  type OpenShellGatewayClient,
  type OpenShellProviderCreateRequest,
  type OpenShellProviderProfile,
  type OpenShellProviderResponse,
} from "../../apps/controller/src/drivers/sandbox/openshell-gateway-client.ts";

type StoredProfile = OpenShellProviderProfile & { resourceVersion: string };
type ProfileMethods = Pick<
  OpenShellGatewayClient,
  "importProviderProfile" | "updateProviderProfile" | "deleteProviderProfile"
>;

type ProviderClient = ProfileMethods &
  Pick<
    OpenShellGatewayClient,
    "getProviderProfile" | "updateProviderCredentials" | "deleteProvider" | "getGatewayInfo"
  > &
  Partial<
    Pick<
      OpenShellGatewayClient,
      "getWorkspace" | "getSandbox" | "detachSandboxProvider" | "getSandboxProviderStatus"
    >
  > & {
    createProvider(provider: OpenShellProviderCreateRequest): Promise<OpenShellProviderResponse>;
    getProvider(workspace: string, name: string): Promise<OpenShellProviderResponse | undefined>;
    listProviders(): Promise<OpenShellProviderResponse[]>;
  };

function providerResponse(provider: OpenShellProviderCreateRequest): OpenShellProviderResponse {
  return {
    workspace: provider.workspace,
    name: provider.name,
    type: provider.type,
    labels: provider.labels,
    config: provider.config ?? {},
    resourceVersion: "1",
  };
}

/** In-memory OpenShell provider and profile store for controlled native-driver tests. */
export function openShellProviderStoreClient(): ProviderClient {
  const providers = new Map<string, OpenShellProviderCreateRequest>();
  const profiles = new Map<string, StoredProfile>();
  let resourceVersion = 0;
  return {
    async getProviderProfile(_workspace: string | null, id: string) {
      return profiles.get(id);
    },
    async importProviderProfile(_workspace, profile) {
      if (profiles.has(profile.id)) {
        throw new Error("provider profile already exists");
      }
      profiles.set(profile.id, {
        ...profile,
        resourceVersion: String(++resourceVersion),
      });
    },
    async updateProviderProfile(_workspace, profile, expectedResourceVersion) {
      if (profiles.get(profile.id)?.resourceVersion !== expectedResourceVersion) {
        throw new Error("provider profile was modified concurrently");
      }
      profiles.set(profile.id, {
        ...profile,
        resourceVersion: String(++resourceVersion),
      });
    },
    async deleteProviderProfile(_workspace, id) {
      profiles.delete(id);
    },
    async createProvider(provider) {
      if (providers.has(provider.name)) {
        throw new OpenShellProviderAlreadyExistsError(provider.name);
      }
      providers.set(provider.name, { ...provider });
      return providerResponse(provider);
    },
    async getProvider(_workspace, name) {
      const provider = providers.get(name);
      return provider === undefined ? undefined : providerResponse(provider);
    },
    async listProviders() {
      return [...providers.values()].map(providerResponse);
    },
    async updateProviderCredentials(_workspace, name, credentials) {
      const provider = providers.get(name);
      assert.ok(provider, `Expected provider ${name} before credential update.`);
      providers.set(name, { ...provider, credentials });
    },
    async deleteProvider(_workspace, name) {
      providers.delete(name);
    },
  };
}
