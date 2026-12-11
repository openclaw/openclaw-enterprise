import {
  importedPluginDigest,
  PluginPackageInspectionError,
  type PluginReleaseDetailsQuery,
  type AuditEvent,
  type InspectedPluginPackage,
  type PluginDriver,
} from "@openclaw-enterprise/contracts";

import type { ControllerAuthority } from "./controller-authority.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { NotImplementedError, ResourceStateConflictError, ScopeViolationError } from "./errors.ts";
import { exactNamespace, lockNamespace } from "./resource-scope.ts";

export type PluginReleaseInput =
  | { readonly archiveBase64: string; readonly marketplaceEntry?: string }
  | {
      readonly archive: Uint8Array;
      readonly marketplaceEntry?: string;
      readonly sourceUrl?: string;
    }
  | { readonly mcpUrl: string; readonly displayName?: string };

export interface PluginReleasePublication {
  readonly digest: string;
  readonly archiveSha256: string;
  readonly audit: (digest: string) => AuditEvent;
}

export function createPluginReleases(dependencies: {
  readonly installationId: string;
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "authorizationDecision" | "holdAuthority"
  >;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly pluginDriver: () => PluginDriver | undefined;
}) {
  const target = (namespaceId: string | null) =>
    namespaceId === null
      ? { kind: "installation" as const, id: dependencies.installationId }
      : { kind: "namespace" as const, id: namespaceId, namespaceId };
  const permission = (namespaceId: string | null) =>
    namespaceId === null ? "administer" : "publish_plugins";

  async function authorizePluginPublication(principalId: string, namespaceId: string | null) {
    await dependencies.authority.authorize(
      principalId,
      permission(namespaceId),
      target(namespaceId),
    );
  }

  async function listPluginReleases(principalId: string, namespaceId: string | null) {
    const resource = target(namespaceId);
    await dependencies.authority.authorize(principalId, "read", resource);
    const driver = dependencies.pluginDriver();
    // A Namespace reader sees the same shared releases as the Agent picker. Each scope
    // still has its own publication permission, even for identical packages.
    return dependencies.transactions.read(async (state) => {
      async function scope(id: string | null) {
        const { decision } = await dependencies.authority.authorizationDecision(
          principalId,
          permission(id),
          target(id),
        );
        return {
          releases: await state.pluginReleases.listScope(id),
          canPublish: !!driver && decision.allowed,
        };
      }
      if (namespaceId !== null) {
        await exactNamespace(state, namespaceId);
      }
      return {
        installation: await scope(null),
        namespace: namespaceId === null ? undefined : await scope(namespaceId),
        hasCatalog: !!driver,
      };
    });
  }

  async function getPluginReleaseDetails(
    principalId: string,
    namespaceId: string | null,
    { pluginId, scope }: PluginReleaseDetailsQuery,
  ) {
    // A Namespace reader may inspect its shared entries without Installation-wide read access.
    await dependencies.authority.authorize(principalId, "read", target(namespaceId));
    return dependencies.transactions.read(async (state) => {
      if (namespaceId !== null) {
        await exactNamespace(state, namespaceId);
      }
      const digest = importedPluginDigest(pluginId);
      const driver = dependencies.pluginDriver();
      const release =
        digest && (scope === "installation" || namespaceId !== null)
          ? await state.pluginReleases.findPublished(
              scope === "installation" ? null : namespaceId,
              digest,
            )
          : undefined;
      const bundled = !digest && scope === "installation" && driver;
      if (!release && !bundled) {
        throw new ScopeViolationError("The plugin release is not published in this scope.");
      }
      return {
        release,
        pluginId,
        publicEndpoint(slot: string) {
          return driver?.credentials?.mcpToolDiscovery?.(pluginId, slot, null, undefined, release)
            ?.endpoint;
        },
      };
    });
  }

  async function changePublication(
    principalId: string,
    namespaceId: string | null,
    change: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    await dependencies.transactions.transact(async (state) => {
      await dependencies.authority.holdAuthority(state);
      const namespace = namespaceId === null ? null : await lockNamespace(state, namespaceId);
      await authorizePluginPublication(principalId, namespaceId);
      if (namespace && namespace.status !== "ready" && namespace.status !== "provisioning") {
        throw new ResourceStateConflictError(
          "The Namespace is unavailable for plugin publication.",
        );
      }
      await change(state);
    });
  }

  async function unpublishPluginRelease(
    principalId: string,
    namespaceId: string | null,
    digest: string,
    audit: AuditEvent,
  ) {
    await authorizePluginPublication(principalId, namespaceId);
    await changePublication(principalId, namespaceId, async (state) => {
      if (!(await state.pluginReleases.unpublish(namespaceId, digest))) {
        throw new ScopeViolationError("The plugin release is not published in this scope.");
      }
      await state.audit.append(audit);
    });
  }

  async function requirePluginPackageImport(
    principalId: string,
    namespaceId: string | null,
  ): Promise<void> {
    await authorizePluginPublication(principalId, namespaceId);
    if (namespaceId !== null) {
      await dependencies.transactions.read((state) => exactNamespace(state, namespaceId));
    }
    const driver = dependencies.pluginDriver();
    if (!driver?.inspectPackage) {
      throw new NotImplementedError(
        "plugin_releases.import",
        "The selected Plugin Driver cannot import a plugin package.",
      );
    }
  }

  async function importPluginRelease(
    principalId: string,
    namespaceId: string | null,
    input: PluginReleaseInput,
    publication?: PluginReleasePublication,
  ) {
    await authorizePluginPublication(principalId, namespaceId);
    if (namespaceId !== null) {
      await dependencies.transactions.read((state) => exactNamespace(state, namespaceId));
    }
    const driver = dependencies.pluginDriver();
    let release: InspectedPluginPackage;
    if ("mcpUrl" in input) {
      if (!driver?.inspectMcpUrl) {
        throw new NotImplementedError(
          "plugin_releases.import",
          "The selected Plugin Driver cannot inspect an MCP URL.",
        );
      }
      release = await driver.inspectMcpUrl(input.mcpUrl, input.displayName);
    } else {
      if (!driver?.inspectPackage) {
        throw new NotImplementedError(
          "plugin_releases.import",
          "The selected Plugin Driver cannot import a plugin package.",
        );
      }
      const archive =
        "archive" in input ? input.archive : Buffer.from(input.archiveBase64, "base64");
      if (
        "archiveBase64" in input &&
        Buffer.from(archive).toString("base64") !== input.archiveBase64
      ) {
        throw new PluginPackageInspectionError(
          "The upload must contain one base64-encoded package.",
        );
      }
      release = await driver.inspectPackage(archive, input.marketplaceEntry);
      if ("sourceUrl" in input && input.sourceUrl) {
        release = {
          ...release,
          presentation: { ...release.presentation, sourceUrl: input.sourceUrl },
        };
      }
    }
    if (publication) {
      if (
        release.digest !== publication.digest ||
        release.archiveSha256 !== publication.archiveSha256
      ) {
        throw new ResourceStateConflictError(
          "The package differs from the preview. Review it again before publishing.",
        );
      }
      if (!release.skills.length && !release.mcpServers.length) {
        throw new PluginPackageInspectionError(
          "The package has no supported skills or hosted MCP servers to publish.",
        );
      }
      await changePublication(principalId, namespaceId, async (state) => {
        await state.pluginReleases.publish(namespaceId, principalId, release);
        await state.audit.append(publication.audit(release.digest));
      });
    }
    const { name, version, description, format, digest, mcpServers, unsupported } = release;
    return {
      name,
      version,
      description,
      format,
      digest,
      archiveSha256: release.archiveSha256,
      skills: release.skills.map(({ name: skill }) => skill),
      mcpServers,
      unsupported,
    };
  }

  return {
    listPluginReleases,
    getPluginReleaseDetails,
    unpublishPluginRelease,
    authorizePluginPublication,
    requirePluginPackageImport,
    importPluginRelease,
  };
}
