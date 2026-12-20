import { connectionCallbackPath } from "@openclaw-enterprise/occ";
import {
  isAuthorizationCodeTemplate,
  type AuditEvent,
  type OccApiOperationId,
  type ConnectionTemplate,
} from "@openclaw-enterprise/contracts";
import type {
  CreateConnectionTemplateInput,
  CreateCredentialClientInput,
  RotateCredentialClientInput,
  OpenClawController,
  PlatformUnitOfWork,
  UpdateConnectionTemplateInput,
} from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { discoverMcpAuthorization } from "../connections/mcp-discovery.ts";

export function withConnectionCallback(
  template: ConnectionTemplate,
  publicOrigin: string | undefined,
): ConnectionTemplate {
  const version = template.current;
  if (!publicOrigin || !isAuthorizationCodeTemplate(version) || !version.oauthMetadata.configured) {
    return template;
  }
  return {
    ...template,
    current: {
      ...version,
      oauthMetadata: {
        ...version.oauthMetadata,
        redirectUri: publicOrigin + connectionCallbackPath(version.oauthMetadata),
      },
    },
  };
}

export type InstallationResourceHandler = (input: {
  controller: OpenClawController;
  meta: { requestId: string };
  publicOrigin: string | undefined;
  holdSession?: (state: PlatformUnitOfWork) => Promise<void>;
  discover: typeof discoverMcpAuthorization;
  actorId: string;
  request: FastifyRequest;
  reply: FastifyReply;
  mutationEvent: (
    details:
      | { connectionTemplateId: string }
      | { credentialClientId: string }
      | { modelProviderId: string },
  ) => AuditEvent;
}) => Promise<void>;

export const connectionTemplateHandlers: Partial<
  Record<OccApiOperationId, InstallationResourceHandler>
> = {
  async listConnectionTemplates({ publicOrigin, meta, controller, actorId, reply }) {
    const data = (await controller.listConnectionTemplates(actorId)).map((template) =>
      withConnectionCallback(template, publicOrigin),
    );
    reply.send({ data, meta });
  },
  async createConnectionTemplate({
    holdSession,
    publicOrigin,
    meta,
    discover,
    controller,
    actorId,
    request,
    reply,
    mutationEvent,
  }) {
    const created = await controller.createConnectionTemplate(
      actorId,
      request.body as CreateConnectionTemplateInput,
      discover,
      (connectionTemplateId) => mutationEvent({ connectionTemplateId }),
      holdSession,
    );
    reply.status(201).send({ data: withConnectionCallback(created, publicOrigin), meta });
  },
  async getConnectionTemplate({ publicOrigin, meta, controller, actorId, request, reply }) {
    const { connectionTemplateId } = request.params as { connectionTemplateId: string };
    const template = await controller.getConnectionTemplate(actorId, connectionTemplateId);
    reply.send({ data: withConnectionCallback(template, publicOrigin), meta });
  },
  async updateConnectionTemplate({
    holdSession,
    publicOrigin,
    meta,
    discover,
    controller,
    actorId,
    request,
    reply,
    mutationEvent,
  }) {
    const { connectionTemplateId } = request.params as { connectionTemplateId: string };
    const updated = await controller.updateConnectionTemplate(
      actorId,
      connectionTemplateId,
      request.body as UpdateConnectionTemplateInput,
      discover,
      mutationEvent({ connectionTemplateId }),
      holdSession,
    );
    reply.send({ data: withConnectionCallback(updated, publicOrigin), meta });
  },
  async deleteConnectionTemplate({
    holdSession,
    controller,
    actorId,
    request,
    reply,
    mutationEvent,
  }) {
    const { connectionTemplateId } = request.params as { connectionTemplateId: string };
    await controller.deleteConnectionTemplate(
      actorId,
      connectionTemplateId,
      mutationEvent({ connectionTemplateId }),
      holdSession,
    );
    reply.status(204).send();
  },
  async discoverConnectionTemplate({ meta, discover, controller, actorId, request, reply }) {
    const data = await controller.discoverConnectionTemplate(
      actorId,
      request.body as { serverUrl: string; issuer?: string },
      discover,
    );
    reply.send({ data, meta });
  },
  async listCredentialClients({ meta, controller, actorId, reply }) {
    const { clients, githubAppRegistration, githubDiscovery, githubAppScopes, jwtBearerScopes } =
      await controller.listCredentialClients(actorId);
    reply.send({
      data: clients,
      meta: {
        ...meta,
        ...(githubAppRegistration && { githubAppRegistration }),
        ...(githubDiscovery && { githubDiscovery }),
        ...(githubAppScopes && { githubAppScopes }),
        ...(jwtBearerScopes && { jwtBearerScopes }),
      },
    });
  },
  async previewGitHubApp({ meta, controller, actorId, reply, request, holdSession }) {
    const data = await controller.previewGitHubApp(
      actorId,
      request.body as Parameters<OpenClawController["previewGitHubApp"]>[1],
      holdSession,
    );
    reply.header("Cache-Control", "no-store").send({ data, meta });
  },
  async listGitHubAppInstallations({ meta, controller, actorId, reply, request, holdSession }) {
    const { credentialClientId } = request.params as { credentialClientId: string };
    const data = await controller.listGitHubAppInstallations(
      actorId,
      credentialClientId,
      (request.query as { savedOnly?: string }).savedOnly === "true",
      holdSession,
    );
    reply.header("Cache-Control", "no-store").send({ data, meta });
  },
  async updateGitHubAppInstallations({
    meta,
    controller,
    actorId,
    reply,
    request,
    holdSession,
    mutationEvent,
  }) {
    const { credentialClientId } = request.params as { credentialClientId: string };
    const data = await controller.updateGitHubAppInstallations(
      actorId,
      credentialClientId,
      request.body as Parameters<OpenClawController["updateGitHubAppInstallations"]>[2],
      mutationEvent({ credentialClientId }),
      holdSession,
    );
    reply.send({ data, meta });
  },
  async listGitHubAppRepositories({ meta, controller, actorId, reply, request, holdSession }) {
    const { credentialClientId, installationId } = request.params as {
      credentialClientId: string;
      installationId: string;
    };
    const data = await controller.listGitHubAppRepositories(
      actorId,
      credentialClientId,
      installationId,
      (request.query as { savedOnly?: string }).savedOnly === "true",
      holdSession,
    );
    reply.header("Cache-Control", "no-store").send({ data, meta });
  },
  async updateGitHubAppRepositories({
    meta,
    controller,
    actorId,
    reply,
    request,
    holdSession,
    mutationEvent,
  }) {
    const { credentialClientId, installationId } = request.params as {
      credentialClientId: string;
      installationId: string;
    };
    const data = await controller.updateGitHubAppRepositories(
      actorId,
      credentialClientId,
      installationId,
      request.body as Parameters<OpenClawController["updateGitHubAppRepositories"]>[3],
      mutationEvent({ credentialClientId }),
      holdSession,
    );
    reply.send({ data, meta });
  },
  async createCredentialClient({
    holdSession,
    meta,
    controller,
    actorId,
    request,
    reply,
    mutationEvent,
  }) {
    const client = await controller.createCredentialClient(
      actorId,
      request.body as CreateCredentialClientInput,
      (credentialClientId) => mutationEvent({ credentialClientId }),
      holdSession,
    );
    reply.status(201).send({ data: client, meta });
  },
  async rotateCredentialClient({
    holdSession,
    meta,
    controller,
    actorId,
    request,
    reply,
    mutationEvent,
  }) {
    const { credentialClientId } = request.params as { credentialClientId: string };
    const client = await controller.rotateCredentialClient(
      actorId,
      credentialClientId,
      request.body as RotateCredentialClientInput,
      mutationEvent({ credentialClientId }),
      holdSession,
    );
    reply.send({ data: client, meta });
  },
  async deleteCredentialClient({
    holdSession,
    controller,
    actorId,
    request,
    reply,
    mutationEvent,
  }) {
    const { credentialClientId } = request.params as { credentialClientId: string };
    await controller.deleteCredentialClient(
      actorId,
      credentialClientId,
      mutationEvent({ credentialClientId }),
      holdSession,
    );
    reply.status(204).send();
  },
};
