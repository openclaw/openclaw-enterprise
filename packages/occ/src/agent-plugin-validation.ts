import { isDeepStrictEqual } from "node:util";
import {
  normalizePluginApprovers,
  normalizePluginDesiredState,
  importedPluginDigest,
  publishedPluginId,
  pluginRuntimeHarnessRequirement,
  type ConnectionTemplateVersion,
  type StoredCredentialSource,
  type HarnessAuthBinding,
  type PluginReleaseMap,
  type OpenClawConfigurationDocument,
  type PluginApprovers,
  type PluginDesiredState,
  type PluginDriver,
  type PluginDriverIdentity,
  type RevisionHarnessDescriptor,
} from "@openclaw-enterprise/contracts";
import { resolveConfiguredHarnessId } from "./configured-harness.ts";
import {
  ConfigurationHarnessError,
  PluginPolicyValidationError,
  ResourceStateConflictError,
} from "./errors.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";

interface AgentPluginValidationDependencies {
  readonly authority: Pick<ControllerAuthority, "authorize">;
  readonly pluginDriver: (harnessId: string, forConfiguration: boolean) => PluginDriver;
  readonly computeImplementation: () => string;
  readonly sandboxImplementation: () => string | undefined;
}

function invalidPluginRequest(): never {
  throw new PluginPolicyValidationError();
}

export function normalizeAgentPlugins(
  plugins: PluginDesiredState | undefined,
): PluginDesiredState | undefined {
  return normalizePluginDesiredState(plugins, invalidPluginRequest);
}

export function normalizeAgentPluginApprovers(approvers: unknown): PluginApprovers | undefined {
  return normalizePluginApprovers(approvers, invalidPluginRequest);
}

export function pluginOwner(
  driver: PluginDriver,
  previous?: {
    readonly plugins?: PluginDesiredState;
    readonly pluginDriver?: PluginDriverIdentity;
  },
): PluginDriverIdentity {
  const identity = { id: driver.id, implementation: driver.implementation };
  if (
    previous?.plugins &&
    Object.keys(previous.plugins).length > 0 &&
    !isDeepStrictEqual(previous.pluginDriver, identity)
  ) {
    throw new ConfigurationHarnessError(
      "Clear the Agent's existing plugin selections before switching Plugin Drivers.",
    );
  }
  return identity;
}

export function validatePluginSettings(
  driver: PluginDriver,
  plugins: PluginDesiredState | undefined,
  approvers: PluginApprovers | undefined,
  values: Readonly<OpenClawConfigurationDocument>,
  source: "request" | "stored" | "deployment",
  releases?: PluginReleaseMap,
): void {
  try {
    driver.validatePolicies(
      plugins ?? {},
      approvers,
      releases,
      source === "deployment" ? "deployment" : "draft",
    );
  } catch (error) {
    if (source !== "request" && error instanceof PluginPolicyValidationError) {
      throw error.withoutRequestPath();
    }
    throw error;
  }
  if (plugins && Object.keys(plugins).length > 0) {
    try {
      driver.validateAgentConfiguration?.(plugins, values);
    } catch (error) {
      if (error instanceof ConfigurationHarnessError) {
        throw error;
      }
      throw new ResourceStateConflictError(
        "The selected Plugin Driver cannot run these plugin selections with this Configuration.",
      );
    }
  }
}

export async function validatePluginCredentialSources(
  driver: PluginDriver | undefined,
  plugins: PluginDesiredState | undefined,
  sources: readonly StoredCredentialSource[],
  harnessAuth?: HarnessAuthBinding | null,
  templates?: ReadonlyMap<string, ConnectionTemplateVersion>,
  releases?: PluginReleaseMap,
): Promise<void> {
  if (plugins && Object.keys(plugins).length) {
    await driver?.credentials?.validate(
      plugins,
      sources,
      harnessAuth?.method === "credential_source" ? harnessAuth.sourceId : undefined,
      templates,
      releases,
    );
  }
}

export function createAgentPluginValidation(dependencies: AgentPluginValidationDependencies) {
  async function selectedNamespacePluginReleases(
    state: PlatformReadView,
    namespaceId: string,
    principalId: string,
    driver: PluginDriver,
    plugins: PluginDesiredState | undefined,
  ): Promise<PluginReleaseMap> {
    const digests = Object.keys(plugins ?? {})
      .map(importedPluginDigest)
      .filter((digest) => digest !== undefined);
    if (!digests.length) {
      return {};
    }

    await dependencies.authority.authorize(principalId, "read", {
      kind: "namespace",
      id: namespaceId,
      namespaceId,
    });
    const releases = driver.inspectPackage
      ? await state.pluginReleases.list(namespaceId, digests)
      : [];
    const entries = releases.map((release) => [publishedPluginId(release), release] as const);
    if (entries.length !== digests.length || entries.some(([id]) => !plugins?.[id])) {
      throw new ConfigurationHarnessError(
        "The imported plugin release is unavailable in this Namespace.",
      );
    }
    return Object.fromEntries(entries);
  }

  async function validateAgentPlugins(
    state: PlatformReadView,
    namespaceId: string,
    principalId: string,
    plugins: PluginDesiredState | undefined,
    approvers: PluginApprovers | undefined,
    readValues: () =>
      Readonly<OpenClawConfigurationDocument> | Promise<Readonly<OpenClawConfigurationDocument>>,
    previous?: {
      readonly plugins?: PluginDesiredState;
      readonly pluginDriver?: PluginDriverIdentity;
    },
    source: "request" | "stored" = "request",
  ): Promise<{
    driver: PluginDriver | undefined;
    releases: PluginReleaseMap | undefined;
  }> {
    const hasSelections = plugins !== undefined && Object.keys(plugins).length > 0;
    if (!hasSelections && !approvers?.length) {
      return { driver: undefined, releases: undefined };
    }
    const values = await readValues();
    const driver = dependencies.pluginDriver(resolveConfiguredHarnessId(values), true);
    if (hasSelections) {
      pluginOwner(driver, previous);
    }
    const releases = await selectedNamespacePluginReleases(
      state,
      namespaceId,
      principalId,
      driver,
      plugins,
    );
    validatePluginSettings(driver, plugins, approvers, values, source, releases);
    return { driver, releases };
  }

  function validatePluginPlacement(
    driver: PluginDriver,
    plugins: PluginDesiredState | undefined,
    harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
    stagedPluginIds?: ReadonlySet<string>,
  ): void {
    if (plugins === undefined || Object.keys(plugins).length === 0) {
      return;
    }
    driver.validatePlacement?.(plugins, harness, dependencies.computeImplementation(), {
      sandbox: dependencies.sandboxImplementation(),
      gateway: undefined,
      ...(stagedPluginIds === undefined ? {} : { stagedPluginIds }),
    });
    const required = pluginRuntimeHarnessRequirement(driver.implementation, harness);
    if (required !== undefined) {
      throw new ConfigurationHarnessError(
        `The Installation's Plugin Driver runs plugins only in ${required}: remove the Agent's plugins, or change its Configuration or execution mode to a Harness that runs them.`,
      );
    }
  }

  return { validateAgentPlugins, validatePluginPlacement, selectedNamespacePluginReleases };
}
