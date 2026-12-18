import { clientCapabilities } from "./installation-handlers.ts";
import type { ComputeDriver, OccApiRoute, ResourceRef } from "@openclaw-enterprise/contracts";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { CreateAuditEvent } from "./service-key-routes.ts";
import type { RequestContext } from "./types.ts";

export interface NamespaceHandlersDeps {
  readonly computeDriver: Readonly<ComputeDriver> | undefined;
  readonly nativeAdminEnabled: boolean;
  readonly setAuditReadTarget: (request: FastifyRequest, resource: ResourceRef) => void;
  readonly event: CreateAuditEvent;
}

export interface NamespaceCollectionInput {
  readonly controller: OpenClawController;
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly body: Record<string, unknown> | undefined;
}

export interface NamespaceScopedInput {
  readonly controller: OpenClawController;
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly namespaceId: string;
}

export function createNamespaceHandlers(deps: NamespaceHandlersDeps) {
  async function handleCollection({
    controller,
    operation,
    context,
    request,
    reply,
    body,
  }: NamespaceCollectionInput): Promise<boolean> {
    if (operation.operationId === "createNamespace") {
      const namespace = await controller.transact(async (unit) => {
        const created = await controller.createNamespace(context.actorId, {
          name: body?.name as string,
          ...(body?.existingNamespace === undefined
            ? {}
            : { existingNamespace: body.existingNamespace as string }),
        });
        const target: ResourceRef = {
          kind: "namespace",
          id: created.id,
          namespaceId: created.id,
        };
        await unit.audit.append(deps.event(operation, request, target, "mutation", context));
        return created;
      });
      reply.status(201).send({ data: namespace, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "listNamespaces") {
      reply.send({
        data: await controller.listNamespaces(context.actorId),
        meta: { requestId: request.id },
      });
      return true;
    }

    return false;
  }

  async function handleNamespace({
    controller,
    operation,
    context,
    request,
    reply,
    namespaceId,
  }: NamespaceScopedInput): Promise<boolean> {
    if (operation.operationId === "getNamespace") {
      const namespace = await controller.getNamespace(context.actorId, namespaceId);
      deps.setAuditReadTarget(request, {
        kind: "namespace",
        id: namespace.id,
        namespaceId: namespace.id,
      });
      reply.send({
        data: namespace,
        meta: { requestId: request.id },
      });
      return true;
    }

    if (operation.operationId === "getNamespaceAgentCapabilities") {
      reply.send({
        data: {
          capabilities: clientCapabilities(
            await controller.getNamespaceAgentCapabilities(context.actorId, namespaceId),
            deps.computeDriver,
            deps.nativeAdminEnabled,
          ),
        },
        meta: { requestId: request.id },
      });
      return true;
    }

    if (operation.operationId === "deleteNamespace") {
      const namespace = await controller.transact(async (unit) => {
        const deleting = await controller.deleteNamespace(context.actorId, namespaceId);
        await unit.audit.append(
          deps.event(
            operation,
            request,
            {
              kind: "namespace",
              id: deleting.id,
              namespaceId: deleting.id,
            },
            "mutation",
            context,
          ),
        );
        return deleting;
      });
      reply.status(202).send({ data: namespace, meta: { requestId: request.id } });
      return true;
    }

    return false;
  }

  return { handleCollection, handleNamespace };
}
