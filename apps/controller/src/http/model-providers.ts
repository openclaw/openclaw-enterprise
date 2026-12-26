import type { ModelProviderSettings, OccApiOperationId } from "@openclaw-enterprise/contracts";
import type { InstallationResourceHandler } from "./connection-templates.ts";

export const modelProviderHandlers: Partial<
  Record<OccApiOperationId, InstallationResourceHandler>
> = {
  async listUsableModelProviders({ controller, actorId, request, meta, reply }) {
    const { namespaceId } = request.params as { namespaceId: string };
    reply.send({ data: await controller.listModelProviders(actorId, namespaceId), meta });
  },
  async listModelProviders({ controller, actorId, meta, reply }) {
    reply.send({ data: await controller.listModelProviders(actorId), meta });
  },
  async getModelProvider({ controller, actorId, request, meta, reply }) {
    const { modelProviderId } = request.params as { modelProviderId: string };
    reply.send({ data: await controller.getModelProvider(actorId, modelProviderId), meta });
  },
  async createModelProvider({
    controller,
    actorId,
    request,
    mutationEvent,
    holdSession,
    meta,
    reply,
  }) {
    const data = await controller.saveModelProvider(
      actorId,
      undefined,
      request.body as ModelProviderSettings,
      (modelProviderId) => mutationEvent({ modelProviderId }),
      holdSession,
    );
    reply.status(201).send({ data, meta });
  },
  async updateModelProvider({
    controller,
    actorId,
    request,
    mutationEvent,
    holdSession,
    meta,
    reply,
  }) {
    const { modelProviderId } = request.params as { modelProviderId: string };
    const { expectedSettingsFingerprint, ...settings } = request.body as ModelProviderSettings & {
      expectedSettingsFingerprint: string;
    };
    const data = await controller.saveModelProvider(
      actorId,
      { id: modelProviderId, expectedSettingsFingerprint },
      settings,
      (modelProviderId) => mutationEvent({ modelProviderId }),
      holdSession,
    );
    reply.send({ data, meta });
  },
};
