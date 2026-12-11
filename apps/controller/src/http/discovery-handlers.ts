import type {
  DiscoverAgentPluginDetailsBody,
  DiscoverAgentPluginsBody,
  DiscoverSavedAgentPluginDetailsBody,
  DiscoverSavedAgentPluginsBody,
  OccApiRoute,
  PluginReleaseDetailsQuery,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import { listMcpToolNames } from "../connections/mcp-tool-discovery.ts";
import type { createPluginMarketplace } from "../plugin-marketplace.ts";
import { jsonPointer } from "./error-details.ts";
import { cappedPath, failure } from "./errors.ts";
import { MAX_JSON_BODY_DEPTH, tooDeepFailure } from "./json-depth.ts";
import { pluginDiscoveryRequestSignal } from "./request-admission.ts";
import type { CreateAuditEvent } from "./service-key-routes.ts";
import type { RequestContext } from "./types.ts";

// Agent preflight wraps a Configuration write one level below the body root.
const PREFLIGHT_CONFIGURATION_VALUES = ["configuration", "values"] as const;

export function extraJsonDepthBelow(operationId: string | undefined) {
  return operationId === "validateAgentCreate" ? PREFLIGHT_CONFIGURATION_VALUES : undefined;
}

export function validateConfiguration(
  value: unknown,
  extraLevelPath?: string,
  depth = 0,
  path = "",
): void {
  // The JSON body parser already refuses deeper bodies; this keeps the rule for any other input.
  if (depth > MAX_JSON_BODY_DEPTH) {
    throw tooDeepFailure(path);
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      validateConfiguration(entry, undefined, depth + 1, `${path}/${index}`);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = `${path}/${jsonPointer(key)}`;
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw failure(400, "INVALID_REQUEST", "The supplied configuration is invalid.", [
        { path: cappedPath(entryPath), code: "INVALID_VALUE" },
      ]);
    }
    const entryDepth = entryPath === extraLevelPath ? depth : depth + 1;
    validateConfiguration(entry, extraLevelPath, entryDepth, entryPath);
  }
}

export function isPluginReleaseRequest(operation: OccApiRoute): boolean {
  return operation.action.startsWith("openclaw.plugin_releases.");
}

export function isPluginReleaseUpload(operation: OccApiRoute): boolean {
  return (
    operation.method === "POST" &&
    operation.iamAction !== "read" &&
    isPluginReleaseRequest(operation)
  );
}

export interface DiscoveryHandlersDeps {
  readonly marketplace: ReturnType<typeof createPluginMarketplace>;
  readonly getManagedMcpDiscoveryTransport: () =>
    Pick<NonNullable<Parameters<typeof listMcpToolNames>[3]>, "resolveHost" | "fetch"> | undefined;
  readonly event: CreateAuditEvent;
}

export interface DiscoveryHandlerInput {
  readonly controller: OpenClawController;
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly params: Record<string, string>;
  readonly body: Record<string, unknown> | undefined;
  readonly namespaceId: string;
}

export function createDiscoveryHandlers(deps: DiscoveryHandlersDeps) {
  const readMcpToolNames = (
    endpoint: string,
    accessToken: string | null,
    signal?: AbortSignal,
    guard?: Parameters<typeof listMcpToolNames>[3],
  ) =>
    listMcpToolNames(endpoint, accessToken, signal, {
      ...deps.getManagedMcpDiscoveryTransport(),
      ...guard,
    });

  async function pluginReleases({
    controller,
    operation,
    context,
    request,
    reply,
    params,
    body,
  }: Omit<DiscoveryHandlerInput, "namespaceId">) {
    const namespaceId = params.namespaceId ?? null;
    reply.header("cache-control", "no-store");
    if (operation.action === "openclaw.plugin_releases.tools") {
      const input = request.body as PluginReleaseDetailsQuery & { slot: string };
      // Never accept a URL or credential from the directory. Recheck the same publication
      // and read grant on each leg of the MCP session.
      const resolve = async () => {
        const source = await controller.getPluginReleaseDetails(
          context.actorId,
          namespaceId,
          input,
        );
        return source.publicEndpoint(input.slot);
      };
      const endpoint = await resolve();
      if (!endpoint) {
        throw new ResourceStateConflictError(
          "Public tool discovery is unavailable for this MCP server.",
        );
      }
      const tools = await readMcpToolNames(endpoint, null, pluginDiscoveryRequestSignal(reply), {
        beforeRequest: async () => {
          if ((await resolve()) !== endpoint) {
            throw new ResourceStateConflictError("The plugin server changed during discovery.");
          }
        },
      });
      reply.send({ data: { tools: [...tools].sort() }, meta: { requestId: request.id } });
      return;
    }
    if (operation.action === "openclaw.plugin_releases.details") {
      const source = await controller.getPluginReleaseDetails(
        context.actorId,
        namespaceId,
        request.query as PluginReleaseDetailsQuery,
      );
      reply.send({ data: deps.marketplace.details(source), meta: { requestId: request.id } });
      return;
    }
    if (operation.method === "GET") {
      const releases = await controller.listPluginReleases(context.actorId, namespaceId);
      const data = deps.marketplace.directory(releases);
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }
    const audit = (digest: string) =>
      deps.event(
        operation,
        request,
        namespaceId === null
          ? { kind: "installation", id: controller.installation.id }
          : { kind: "namespace", id: namespaceId, namespaceId },
        "mutation",
        context,
        undefined,
        { outcome: "success", details: { digest } },
      );
    if (operation.method === "DELETE") {
      const digest = params.digest!;
      await controller.unpublishPluginRelease(context.actorId, namespaceId, digest, audit(digest));
      reply.code(204).send();
      return;
    }
    const ref = typeof body?.ref === "string" ? { ref: body.ref } : {};
    if (operation.action === "openclaw.plugin_releases.marketplace") {
      await controller.requirePluginPackageImport(context.actorId, namespaceId);
      const data = await deps.marketplace.list(
        { repositoryUrl: body?.repositoryUrl as string, ...ref },
        pluginDiscoveryRequestSignal(reply),
      );
      reply.send({ data, meta: { requestId: request.id } });
      return;
    }
    const entry =
      typeof body?.marketplaceEntry === "string" ? { marketplaceEntry: body.marketplaceEntry } : {};
    let github: Awaited<ReturnType<typeof deps.marketplace.resolve>> | undefined;
    if (typeof body?.repositoryUrl === "string") {
      await controller.requirePluginPackageImport(context.actorId, namespaceId);
      github = await deps.marketplace.resolve(
        {
          repositoryUrl: body.repositoryUrl,
          ...entry,
          ...ref,
          ...(typeof body.commit === "string" && { commit: body.commit }),
          ...(typeof body.archiveSha256 === "string" && {
            archiveSha256: body.archiveSha256,
          }),
        },
        pluginDiscoveryRequestSignal(reply),
      );
    }
    const source = github
      ? { archive: github.archive, sourceUrl: github.sourceUrl, ...entry }
      : typeof body?.mcpUrl === "string"
        ? { mcpUrl: body.mcpUrl }
        : { archiveBase64: body?.archiveBase64 as string, ...entry };
    const result = await controller.importPluginRelease(
      context.actorId,
      namespaceId,
      {
        ...source,
        ...(typeof body?.displayName === "string" && { displayName: body.displayName }),
        ...(typeof body?.description === "string" && { description: body.description }),
      },
      operation.action === "openclaw.plugin_releases.publish"
        ? {
            digest: body?.digest as string,
            archiveSha256: body?.archiveSha256 as string,
            audit,
          }
        : undefined,
    );
    reply.send({
      data: github ? { ...result, commit: github.commit } : result,
      meta: { requestId: request.id },
    });
  }

  async function handle({
    controller,
    operation,
    context,
    request,
    reply,
    params,
    body,
    namespaceId,
  }: DiscoveryHandlerInput): Promise<boolean> {
    if (operation.operationId === "discoverAgentModels") {
      const models = await controller.discoverAgentModels(context.actorId, namespaceId, {
        provider: body?.provider as string,
        authMethod: body?.authMethod as "api_key" | "codex_pat",
        apiKey: body?.apiKey as string,
      });
      reply.header("cache-control", "no-store");
      reply.send({ data: models, meta: { requestId: request.id } });
      return true;
    }

    if (
      operation.operationId === "discoverAgentPlugins" ||
      operation.operationId === "discoverAgentPluginDetails"
    ) {
      const result =
        operation.operationId === "discoverAgentPlugins"
          ? await controller.discoverAgentPlugins(
              context.actorId,
              namespaceId,
              body as DiscoverAgentPluginsBody,
              pluginDiscoveryRequestSignal(reply),
            )
          : await controller.discoverAgentPluginDetails(
              context.actorId,
              namespaceId,
              body as DiscoverAgentPluginDetailsBody,
              pluginDiscoveryRequestSignal(reply),
              readMcpToolNames,
            );
      reply.header("cache-control", "no-store");
      reply.send({ data: result, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "getSavedAgentPluginPolicyCapabilities") {
      const capabilities = await controller.getSavedAgentPluginPolicyCapabilities(
        context.actorId,
        namespaceId,
        params.agentId as string,
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: capabilities, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "discoverSavedAgentPlugins") {
      const catalog = await controller.discoverSavedAgentPlugins(
        context.actorId,
        namespaceId,
        params.agentId as string,
        (body ?? {}) as DiscoverSavedAgentPluginsBody,
        pluginDiscoveryRequestSignal(reply),
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: catalog, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "discoverSavedAgentPluginDetails") {
      const plugin = await controller.discoverSavedAgentPluginDetails(
        context.actorId,
        namespaceId,
        params.agentId as string,
        body as DiscoverSavedAgentPluginDetailsBody,
        pluginDiscoveryRequestSignal(reply),
        readMcpToolNames,
      );
      reply.header("cache-control", "no-store");
      reply.send({ data: plugin, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "lookupChannelDirectory") {
      const directory = await controller.lookupChannelDirectory(context.actorId, namespaceId, {
        sourceId: body?.sourceId as string,
        // Clients written before provider selection omit it; their lookups are Slack lookups.
        provider: (body?.provider as string | undefined) ?? "slack",
        ...(body?.context === undefined ? {} : { context: body.context as Record<string, string> }),
        kind: body?.kind as "users" | "channels",
        ...(body?.query === undefined ? {} : { query: body.query as string }),
        ...(body?.cursor === undefined ? {} : { cursor: body.cursor as string }),
        ...(body?.ids === undefined ? {} : { ids: body.ids as string[] }),
        ...(body?.agentId === undefined ? {} : { agentId: body.agentId as string }),
        ...(body?.configurationId === undefined
          ? {}
          : { configurationId: body.configurationId as string }),
      });
      reply.header("cache-control", "no-store");
      reply.send({ data: directory, meta: { requestId: request.id } });
      return true;
    }

    return false;
  }

  return { handle, pluginReleases };
}
