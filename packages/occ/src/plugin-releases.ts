import { createHash } from "node:crypto";
import {
  canonicalPluginPackageContent,
  isName,
  pluginReleaseSummary,
  publishedPluginId,
  PluginPackageInspectionError,
  type Namespace,
  type PluginComponentSelection,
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

type PackageSource = (
  { readonly archiveBase64: string } | { readonly archive: Uint8Array; readonly sourceUrl?: string }
) & {
  readonly marketplaceEntry?: string;
  readonly components?: PluginComponentSelection;
};

export type PluginReleaseInput = (PackageSource | { readonly mcpUrl: string }) & {
  readonly displayName?: string;
  readonly description?: string;
};

export interface PluginReleasePublication {
  readonly digest: string;
  readonly archiveSha256: string;
  readonly audit: (digest: string) => AuditEvent;
}

export function decodePluginArchive(archiveBase64: string) {
  const archive = Buffer.from(archiveBase64, "base64");
  if (archive.toString("base64") !== archiveBase64) {
    throw new PluginPackageInspectionError("The upload must contain one base64-encoded package.");
  }
  return archive;
}

function selectComponents(release: InspectedPluginPackage, selection: PluginComponentSelection) {
  const skills = new Set(selection.skills);
  const servers = new Set(selection.mcpServers);
  if (!skills.size && !servers.size) {
    throw new PluginPackageInspectionError("Select at least one skill or MCP server.");
  }
  if (skills.size !== selection.skills.length || servers.size !== selection.mcpServers.length) {
    throw new PluginPackageInspectionError("Select each skill or MCP server only once.");
  }
  // Preserve the inspected order so a selection has the same digest in any request order.
  const selected = {
    ...release,
    skills: release.skills.filter(({ name }) => skills.has(name)),
    mcpServers: release.mcpServers.filter(({ name }) => servers.has(name)),
  };
  if (selected.skills.length !== skills.size || selected.mcpServers.length !== servers.size) {
    throw new PluginPackageInspectionError(
      "The package does not contain a selected skill or MCP server.",
    );
  }
  if (release.presentation?.skillIcons) {
    const { skillIcons, ...presentation } = release.presentation;
    const icons = Object.entries(skillIcons).filter(([name]) => skills.has(name));
    selected.presentation = {
      ...presentation,
      ...(icons.length && { skillIcons: Object.fromEntries(icons) }),
    };
  }
  return selected;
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

  function canChangePublication(namespace: Readonly<Namespace> | null) {
    return !namespace || namespace.status === "ready" || namespace.status === "provisioning";
  }

  async function listPluginReleases(principalId: string, namespaceId: string | null) {
    const resource = target(namespaceId);
    await dependencies.authority.authorize(principalId, "read", resource);
    const driver = dependencies.pluginDriver();
    // A Namespace reader sees the same shared releases as the Agent picker. Each scope
    // still has its own publication permission, even for identical packages.
    return dependencies.transactions.read(async (state) => {
      async function scope(id: string | null) {
        const namespace = id === null ? null : await exactNamespace(state, id);
        const { decision } = await dependencies.authority.authorizationDecision(
          principalId,
          permission(id),
          target(id),
        );
        const canManage = decision.allowed && canChangePublication(namespace);
        return {
          releases: await state.pluginReleases.listScope(id),
          canPublish: canManage && !!driver,
          canUnpublish: canManage,
        };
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
      const driver = dependencies.pluginDriver();
      const bundled = scope === "installation" && driver?.bundledReleases?.has(pluginId);
      const release =
        !bundled && (scope === "installation" || namespaceId !== null)
          ? await state.pluginReleases.findPublished(
              scope === "installation" ? null : namespaceId,
              pluginId,
            )
          : undefined;
      if (!release && !bundled) {
        throw new ScopeViolationError("The plugin release is not published in this scope.");
      }
      const summary = release && pluginReleaseSummary(release);
      return {
        release,
        pluginId,
        publicEndpoint(slot: string) {
          return driver?.credentials?.mcpToolDiscovery?.(pluginId, slot, null, undefined, summary)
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
      if (!canChangePublication(namespace)) {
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

  async function importDriver(principalId: string, namespaceId: string | null) {
    await authorizePluginPublication(principalId, namespaceId);
    if (namespaceId !== null) {
      await dependencies.transactions.read((state) => exactNamespace(state, namespaceId));
    }
    return dependencies.pluginDriver();
  }

  function requirePackageInspector(driver: PluginDriver | undefined) {
    if (!driver?.inspectPackage) {
      throw new NotImplementedError(
        "plugin_releases.import",
        "The selected Plugin Driver cannot import a plugin package.",
      );
    }
    return driver.inspectPackage.bind(driver);
  }

  // Check access and the Driver before fetching a remote package.
  async function requirePluginPackageImport(principalId: string, namespaceId: string | null) {
    requirePackageInspector(await importDriver(principalId, namespaceId));
  }

  async function importPluginRelease(
    principalId: string,
    namespaceId: string | null,
    input: PluginReleaseInput,
    publication?: PluginReleasePublication,
  ) {
    const driver = await importDriver(principalId, namespaceId);
    const displayName = input.displayName?.trim();
    const description = input.description?.trim();
    if (input.displayName !== undefined && !isName(displayName)) {
      throw new PluginPackageInspectionError("Use a single-line plugin display name.");
    }
    let release: InspectedPluginPackage;
    if ("mcpUrl" in input) {
      if (!driver?.inspectMcpUrl) {
        throw new NotImplementedError(
          "plugin_releases.import",
          "The selected Plugin Driver cannot inspect an MCP URL.",
        );
      }
      release = await driver.inspectMcpUrl(input.mcpUrl, displayName);
    } else {
      const inspect = requirePackageInspector(driver);
      const archive = "archive" in input ? input.archive : decodePluginArchive(input.archiveBase64);
      release = await inspect(archive, input.marketplaceEntry);
    }
    const sourceUrl = "sourceUrl" in input && input.sourceUrl;
    const components = "components" in input && input.components;
    if (sourceUrl || displayName || description || components) {
      const selected = components ? selectComponents(release, components) : release;
      const reviewed = {
        ...selected,
        ...(displayName && { displayName }),
        ...(description && { description }),
        presentation: {
          ...selected.presentation,
          ...(sourceUrl && { sourceUrl }),
          ...(displayName && { displayName }),
          ...(description && { longDescription: description }),
        },
      };
      // Bind edits to the reviewed release without changing the inspected source hash.
      if (
        components ||
        reviewed.displayName !== release.displayName ||
        reviewed.description !== release.description
      ) {
        reviewed.digest = createHash("sha256")
          .update(canonicalPluginPackageContent(reviewed))
          .digest("hex");
      }
      release = reviewed;
    }
    const id = publishedPluginId(release);
    if (id.length > 253) {
      throw new PluginPackageInspectionError(
        "The plugin name and version exceed the 253-character Agent selection limit.",
      );
    }
    if (driver?.bundledReleases?.has(id)) {
      throw new ResourceStateConflictError("This plugin name and version are already bundled.");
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
        if (await state.pluginReleases.publish(namespaceId, principalId, release)) {
          await state.audit.append(publication.audit(release.digest));
        }
      });
    }
    const { name, version, format, digest, mcpServers, unsupported } = release;
    return {
      id,
      name: release.displayName ?? name,
      version,
      description: release.description,
      format,
      digest,
      archiveSha256: release.archiveSha256,
      skills: release.skills.map(({ name: skill }) => skill),
      mcpServers,
      unsupported: unsupported.map(({ component, reason, displayReason }) => ({
        component,
        reason: displayReason ?? reason,
      })),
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
