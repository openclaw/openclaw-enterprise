import type {
  CredentialSourceReference,
  DiscoverSavedAgentPluginDetailsBody,
  OccApiRoute,
} from "@openclaw-enterprise/contracts";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import { listManagedMcpToolNames } from "../connections/mcp-tool-discovery.ts";
import type { fetchGithubMarketplace } from "../drivers/plugin/github-marketplace.ts";
import { listPluginMarketplaceEntries } from "../drivers/plugin/import-package.ts";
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

export function isPluginReleaseUpload(operation: OccApiRoute): boolean {
  return (
    operation.operationId === "listPluginMarketplace" ||
    operation.operationId === "previewPluginRelease" ||
    operation.operationId === "publishPluginRelease"
  );
}

export interface DiscoveryHandlersDeps {
  readonly fetchGithubMarketplace: typeof fetchGithubMarketplace;
  readonly getManagedMcpDiscoveryTransport: () =>
    | Pick<NonNullable<Parameters<typeof listManagedMcpToolNames>[3]>, "resolveHost" | "fetch">
    | undefined;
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
  const readManagedMcpToolNames = (
    endpoint: string,
    accessToken: string,
    signal?: AbortSignal,
    guard?: Parameters<typeof listManagedMcpToolNames>[3],
  ) =>
    listManagedMcpToolNames(endpoint, accessToken, signal, {
      ...deps.getManagedMcpDiscoveryTransport(),
      ...guard,
    });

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

    if (isPluginReleaseUpload(operation)) {
      // These routes share the pre-body Namespace authorization and per-actor budget.
      const entry =
        typeof body?.marketplaceEntry === "string"
          ? { marketplaceEntry: body.marketplaceEntry }
          : {};
      const github =
        typeof body?.repositoryUrl === "string"
          ? await deps.fetchGithubMarketplace(
              {
                repositoryUrl: body.repositoryUrl,
                ...entry,
                ...(operation.operationId === "listPluginMarketplace" && { listOnly: true }),
                ...(typeof body.ref === "string" && { ref: body.ref }),
                ...(typeof body.commit === "string" && { commit: body.commit }),
                ...(typeof body.archiveSha256 === "string" && {
                  archiveSha256: body.archiveSha256,
                }),
              },
              pluginDiscoveryRequestSignal(reply),
            )
          : undefined;
      reply.header("cache-control", "no-store");
      if (operation.operationId === "listPluginMarketplace" && github) {
        const entries = await listPluginMarketplaceEntries(github.archive);
        reply.send({ data: { commit: github.commit, entries }, meta: { requestId: request.id } });
        return true;
      }
      const result = await controller.importPluginRelease(
        context.actorId,
        namespaceId,
        github
          ? { archive: github.archive, ...entry }
          : typeof body?.mcpUrl === "string"
            ? {
                mcpUrl: body.mcpUrl,
                ...(typeof body.displayName === "string" && { displayName: body.displayName }),
              }
            : { archiveBase64: body?.archiveBase64 as string, ...entry },
        operation.operationId === "publishPluginRelease"
          ? {
              digest: body?.digest as string,
              archiveSha256: body?.archiveSha256 as string,
              audit: (digest: string) =>
                deps.event(
                  operation,
                  request,
                  { kind: "namespace", id: namespaceId, namespaceId },
                  "mutation",
                  context,
                  undefined,
                  { outcome: "success", details: { digest } },
                ),
            }
          : undefined,
      );
      reply.send({
        data: github ? { ...result, commit: github.commit } : result,
        meta: { requestId: request.id },
      });
      return true;
    }

    if (
      operation.operationId === "discoverAgentPlugins" ||
      operation.operationId === "discoverAgentPluginDetails"
    ) {
      const input = {
        harnessId: body?.harnessId as "codex" | "openclaw",
        ...(body?.credentialSource === undefined
          ? {}
          : { credentialSource: body.credentialSource as CredentialSourceReference }),
      };
      const result =
        operation.operationId === "discoverAgentPlugins"
          ? await controller.discoverAgentPlugins(
              context.actorId,
              namespaceId,
              {
                ...input,
                ...(body?.cursor === undefined ? {} : { cursor: body.cursor as string }),
                ...(body?.q === undefined ? {} : { q: body.q as string }),
              },
              pluginDiscoveryRequestSignal(reply),
            )
          : await controller.discoverAgentPluginDetails(
              context.actorId,
              namespaceId,
              {
                ...input,
                pluginId: body?.pluginId as string,
                ...(body?.managedConnection === undefined
                  ? {}
                  : {
                      managedConnection: body.managedConnection as {
                        slot: string;
                        sourceId: string;
                      },
                    }),
              },
              pluginDiscoveryRequestSignal(reply),
              readManagedMcpToolNames,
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
        {
          ...(body?.credentialSource === undefined
            ? {}
            : { credentialSource: body.credentialSource as CredentialSourceReference }),
          ...(body?.cursor === undefined ? {} : { cursor: body.cursor as string }),
          ...(body?.q === undefined ? {} : { q: body.q as string }),
        },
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
        readManagedMcpToolNames,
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

  return { handle };
}
