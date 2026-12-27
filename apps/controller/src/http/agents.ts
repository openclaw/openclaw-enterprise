import { runtimeAuditReference } from "@openclaw-enterprise/audit";
import { Check } from "typebox/value";

import {
  WORKSPACE_DEFAULTS_ID,
  harnessAuthBindingFromSnapshot,
  normalizeInitialWorkspaceFiles,
  type Agent,
  type OpenClawConfigurationDocument,
  type AgentRead,
  type AgentRevisionRead,
  type AgentRuntimeCredentialsBody,
  type AgentStopQuery,
  type FirstDeploymentIntent,
  RepositoryOptionSchema,
  PlatformIds,
} from "@openclaw-enterprise/contracts";
import {
  AuditAppendUnavailableError,
  NamespaceNotReadyError,
  RepositoryOptionsUnavailableError,
  type AgentProvisioningProgress,
  type AuthorizedAgentDeployment,
  type CreateAgentInput,
  type DeployAgentInput,
  type HarnessResolver,
  type ProvisionAgentInput,
  type UpdateAgentInput,
  type ValidateAgentCreateInput,
} from "@openclaw-enterprise/occ";
import type { FastifyRequest } from "fastify";
import { loadRuntimeConfigurationSchema } from "../admission/runtime-configuration-schema.ts";
import {
  normalizeNativeAdminDomain,
  prepareNativeAdminConfiguration,
  type NativeAdminAccessConfig,
} from "../gateway/native-admin.ts";
import { failure } from "./errors.ts";
import type { RequestContext, ResourceHandler, ResourceHandlers } from "./types.ts";

interface AgentHandlerOptions {
  readonly nativeAdmin: NativeAdminAccessConfig | undefined;
  readonly publicOrigin: string | undefined;
  readonly installationId: string;
  readonly resolveHarness: HarnessResolver;
  readonly requireCredentialCsrf: (request: FastifyRequest) => void;
  readonly rejectDeployment: (request: FastifyRequest, context: RequestContext) => Promise<void>;
}

export function clientRepositoryAssignment(access: Agent["repositoryAccess"]) {
  if (access === undefined) {
    return {};
  }
  const { assignmentVersion, ...repositoryAccess } = access;
  return {
    repositoryAccess,
    ...(assignmentVersion === undefined ? {} : { repositoryAssignmentVersion: assignmentVersion }),
  };
}

function clientAgent(agent: Readonly<AgentRead>): Record<string, unknown> {
  if ("configurationReadError" in agent) {
    return { ...agent, platformDrivers: agent.platformDrivers ?? [] };
  }
  return {
    sandboxPolicyEditing: agent.sandboxPolicyEditing === true,
    id: agent.id,
    namespaceId: agent.namespaceId,
    name: agent.name,
    servicePrincipalId: agent.servicePrincipalId,
    configurationId: agent.configurationId,
    backendId: agent.backendId,
    executionMode: agent.executionMode,
    gatewayManagedMode: agent.gatewayManagedMode,
    platformDrivers: agent.platformDrivers ?? [],
    networkProxy: agent.networkProxy,
    modelProviderId: agent.modelProviderId,
    plugins: agent.plugins,
    pluginApprovers: agent.pluginApprovers,
    ...clientRepositoryAssignment(agent.repositoryAccess),
    harnessAuth: agent.harnessAuth,
    ...(agent.credentialSources === undefined || agent.credentialSources.length === 0
      ? {}
      : { credentialSources: agent.credentialSources }),
    activeRevisionId: agent.activeRevisionId,
    desiredRuntimeState: agent.desiredRuntimeState,
    status: agent.status,
    createdAt: agent.createdAt,
  };
}

function agentProvisioningUrl(namespaceId: string, workId: string): string {
  return `/namespaces/${encodeURIComponent(namespaceId)}/agents/provision/${encodeURIComponent(workId)}`;
}

function clientAgentProvisioning(
  provisioning: Readonly<AgentProvisioningProgress>,
  namespaceId: string,
): Record<string, unknown> {
  return {
    requestId: provisioning.requestId,
    workId: provisioning.workId,
    status: provisioning.status,
    phase: provisioning.phase,
    attemptCount: provisioning.attemptCount,
    updatedAt: provisioning.updatedAt,
    agentId: provisioning.agentId,
    configurationId: provisioning.configurationId,
    revisionId: provisioning.revisionId,
    url: provisioning.url ?? agentProvisioningUrl(namespaceId, provisioning.workId),
    error: provisioning.error,
    progress: provisioning.progress,
  };
}

function deploymentAudit(
  mutationEvent: Parameters<ResourceHandler>[0]["mutationEvent"],
  { revision, authorization }: AuthorizedAgentDeployment,
) {
  const { id, namespaceId, platform = [] } = revision;
  const resource = { kind: "agent_revision", id, namespaceId } as const;
  const platformDrivers = platform.map(({ id }) => runtimeAuditReference(id));
  const event = mutationEvent(resource, undefined, authorization);
  const deployment = { ...event, details: { ...event.details, platformDrivers } };
  const gatewayExtensions = platform.flatMap(({ id, manifest }) =>
    (manifest.gateway?.extensions ?? []).map((extension) => ({
      registrationId: runtimeAuditReference(id),
      id: runtimeAuditReference(extension.id),
      sha256: extension.sha256,
    })),
  );
  if (!gatewayExtensions.length) {
    return deployment;
  }

  // The 8192-byte PostgreSQL limit includes the whole row. Count whitespace for
  // JSONB separators and leave 1 KiB for the storage envelope.
  const fits = (record: unknown) => Buffer.byteLength(JSON.stringify(record, null, 1)) <= 7 * 1024;
  const inline = { ...deployment, details: { ...deployment.details, gatewayExtensions } };
  if (fits(inline)) {
    return inline;
  }

  // Keep the grant list on the deployment. If even the registration IDs
  // cannot fit alongside it, carry those IDs on the first continuation.
  const moveDrivers = !fits(deployment);
  // Two safe IDs (at most 71 bytes each) and a 64-byte digest fit in 256 JSONB
  // bytes. Allow 4 KiB of descriptors, or 2 KiB alongside up to 32 driver IDs.
  const batchSize = moveDrivers ? 8 : 16;
  const batchCount = Math.ceil(gatewayExtensions.length / batchSize);
  const details = { ...event.details };
  delete details.iamEvidence;
  return [
    {
      ...event,
      details: {
        ...event.details,
        ...(moveDrivers ? { platformDriverCount: platformDrivers.length } : { platformDrivers }),
        gatewayExtensionCount: gatewayExtensions.length,
      },
    },
    ...Array.from({ length: batchCount }, (_, batchIndex) => ({
      ...mutationEvent(resource, undefined, authorization),
      action: "openclaw.agents.platform.extensions",
      details: {
        ...details,
        ...(moveDrivers && batchIndex === 0 && { platformDrivers }),
        deploymentEventId: deployment.id,
        batchIndex,
        batchCount,
        gatewayExtensions: gatewayExtensions.slice(
          batchIndex * batchSize,
          (batchIndex + 1) * batchSize,
        ),
      },
    })),
  ];
}

function clientRevision(revision: Readonly<AgentRevisionRead>): Record<string, unknown> {
  if ("configurationReadError" in revision) {
    return { ...revision };
  }
  const directEnvironments = new Map<string, string>();
  for (const binding of revision.credentialDeployment?.bindings ?? []) {
    if (binding.consumer.kind === "credential_source") {
      directEnvironments.set(binding.sourceRef.id, binding.projection.environment);
    }
  }
  return {
    id: revision.id,
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    revision: revision.revision,
    configurationId: revision.configurationId,
    configurationKind: revision.configurationKind,
    configurationGeneration: revision.configurationGeneration,
    backendId: revision.backendId,
    development: revision.development,
    gatewayManagedMode: revision.gatewayManagedMode,
    platformDrivers: revision.platform?.map((d) => d.id) ?? [],
    networkProxy: revision.networkProxy,
    configuration: revision.configuration,
    harness: revision.harness,
    compute: { id: revision.compute.id, implementation: revision.compute.implementation },
    sandboxDriverId: revision.sandboxDriverId,
    secretBindings: revision.secretBindings,
    // The pinned Namespace releases stay in the stored revision; the response carries the selection.
    plugins: revision.plugins && {
      driver: revision.plugins.driver,
      plugins: revision.plugins.plugins,
    },
    pluginApprovers: revision.pluginApprovers,
    ...(revision.repositoryCredentials === undefined
      ? {}
      : {
          repositoryCredentials: {
            driver: revision.repositoryCredentials.driver,
            ...(revision.repositoryCredentials.authorization === "credential_source" && {
              grants: revision.sandboxPolicy?.repositoryNetworkPolicy?.grants.map(
                ({ repository, access }) => ({ repository, access }),
              ),
            }),
            ...(revision.repositoryCredentials.deadlineWallMs === undefined
              ? {}
              : { deadlineWallMs: revision.repositoryCredentials.deadlineWallMs }),
            bindings: revision.repositoryCredentials.bindings.map(({ repositoryRef, profile }) => ({
              repositoryRef,
              profile,
            })),
          },
        }),
    harnessAuth: harnessAuthBindingFromSnapshot(revision.harnessAuth),
    ...(revision.credentialSources === undefined
      ? {}
      : {
          credentialSources: revision.credentialSources.map(({ sourceId }) => {
            const environment = directEnvironments.get(sourceId);
            return environment === undefined ? { sourceId } : { sourceId, environment };
          }),
        }),
    createdAt: revision.createdAt,
  };
}

async function listRepositoryOptions({
  controller,
  context,
  request,
  reply,
  params,
  namespaceId,
}: Parameters<ResourceHandler>[0]) {
  const result = await controller
    .listRepositoryOptions(
      context.actorId,
      namespaceId,
      context.operation.operationId === "listAgentRepositoryOptions" ? params.agentId : undefined,
      request.query as { githubAppClientId?: string; githubInstallationId?: string },
    )
    .catch((error: unknown) => {
      if (error instanceof RepositoryOptionsUnavailableError) {
        throw failure(503, "REPOSITORY_OPTIONS_UNAVAILABLE", "Repository options are unavailable.");
      }
      throw error;
    });
  reply.send({
    data: result.options.map(
      ({ repositoryRef, displayName, allowedProfiles, description, ...catalog }) => ({
        ...(catalog.githubSelection && { githubSelection: catalog.githubSelection }),
        ...("githubAccess" in catalog &&
        Check(RepositoryOptionSchema.properties.githubAccess, catalog.githubAccess)
          ? { githubAccess: catalog.githubAccess }
          : {}),
        repositoryRef,
        displayName,
        allowedProfiles,
        ...(description === undefined ? {} : { description }),
      }),
    ),
    meta: {
      requestId: request.id,
      ...(result.notConfigured ? { notConfigured: true } : {}),
      ...(result.githubInstallations && { githubInstallations: result.githubInstallations }),
    },
  });
}

function validateWorkspaceSetup(
  input: Pick<CreateAgentInput, "initialWorkspaceFiles" | "workspaceDefaultsId">,
): void {
  try {
    normalizeInitialWorkspaceFiles(input.initialWorkspaceFiles);
  } catch {
    throw failure(
      400,
      "INVALID_REQUEST",
      "Initial workspace files must use the four allowed names and valid Unicode without NUL, within 16 KiB per file.",
    );
  }
  if (
    input.workspaceDefaultsId !== undefined &&
    input.workspaceDefaultsId !== WORKSPACE_DEFAULTS_ID
  ) {
    throw failure(
      409,
      "RESOURCE_CONFLICT",
      "Workspace defaults changed. Reload the create form before submitting.",
    );
  }
}

// Closed Fastify body schemas admit these input fields. Handlers supply route scope
// after spreading the body; omitted fields and explicit null stay distinct.
export function createAgentHandlers(options: AgentHandlerOptions) {
  function prepareBrowserAccess(
    agent: Pick<Agent, "id" | "namespaceId">,
    values: Readonly<OpenClawConfigurationDocument>,
  ): Readonly<OpenClawConfigurationDocument> {
    if (!options.nativeAdmin?.enabled || !options.nativeAdmin.domain || !options.publicOrigin) {
      throw failure(
        400,
        "INVALID_REQUEST",
        "Agent browser access is not enabled on this Installation.",
      );
    }
    if ((normalizeNativeAdminDomain(options.nativeAdmin.domain)?.length ?? 0) > 214) {
      throw failure(
        400,
        "INVALID_REQUEST",
        "Native admin Agent domain must not exceed 214 characters.",
      );
    }
    return prepareNativeAdminConfiguration(values, {
      agent,
      installationId: options.installationId,
      publicOrigin: options.publicOrigin,
      domain: options.nativeAdmin.domain,
      gitCoauthor: options.nativeAdmin.gitCoauthor === true,
    });
  }
  return {
    listRepositoryOptions,
    listAgentRepositoryOptions: listRepositoryOptions,
    async listAgentStandingApprovals({ controller, context, namespaceId, params, request, reply }) {
      const data = await controller.listAgentStandingApprovals(
        context.actorId,
        namespaceId,
        params.agentId!,
      );
      reply.header("cache-control", "no-store").send({ data, meta: { requestId: request.id } });
    },
    async listAgentStandingApprovalScopes({
      controller,
      context,
      namespaceId,
      params,
      request,
      reply,
    }) {
      const data = await controller.listAgentStandingApprovalScopes(
        context.actorId,
        namespaceId,
        params.agentId!,
      );
      reply.header("cache-control", "no-store").send({ data, meta: { requestId: request.id } });
    },
    async removeAgentStandingApproval({
      controller,
      context,
      namespaceId,
      params,
      body,
      reply,
      mutationEvent,
      transactIAM,
    }) {
      await transactIAM(async (unit) => {
        await controller.removeAgentStandingApproval(context.actorId, {
          namespaceId,
          agentId: params.agentId!,
          approvalId: params.approvalId!,
          expectedGeneration: (body as { expectedGeneration: number }).expectedGeneration,
        });
        await unit.audit.append(mutationEvent({ kind: "agent", id: params.agentId!, namespaceId }));
      });
      reply.status(204).send();
    },
    async checkGatewayImportVersion({
      controller,
      context,
      request,
      reply,
      body,
      namespaceId,
      mutationEvent,
    }) {
      const data = await controller.checkGatewayImportVersion(
        context.actorId,
        namespaceId,
        body as { requestId: string; backupVersion: string },
        (id) => mutationEvent({ kind: "agent", namespaceId, id }),
      );
      reply.status(202).send({ data, meta: { requestId: request.id } });
    },
    async getGatewayImportVersion({ controller, context, request, reply, params, namespaceId }) {
      const data = await controller.getGatewayImportVersion(
        context.actorId,
        namespaceId,
        params.checkId!,
      );
      reply.send({ data, meta: { requestId: request.id } });
    },
    async provisionAgent({
      controller,
      context,
      request,
      reply,
      body,
      namespaceId,
      mutationEvent,
    }) {
      const { nativeAdmin, ...input } = body as Omit<ProvisionAgentInput, "namespaceId"> & {
        nativeAdmin?: boolean;
      };
      validateWorkspaceSetup(input);
      const provisioned = await controller.provisionAgent(
        context.actorId,
        { ...input, namespaceId },
        (provisioned) =>
          mutationEvent({
            kind: "agent",
            id: provisioned.provisioning.agentId ?? provisioned.provisioning.workId,
            namespaceId,
          }),
        nativeAdmin === true
          ? {
              key: "native-admin",
              prepare: prepareBrowserAccess,
            }
          : undefined,
      );
      const result = {
        provisioning: clientAgentProvisioning(provisioned.provisioning, namespaceId),
      };
      reply.status(202).send({ data: result, meta: { requestId: request.id } });
    },
    async createAgent({ controller, context, request, reply, body, namespaceId, mutationEvent }) {
      const { nativeAdmin, expectedConfigurationGeneration, ...input } = body as Omit<
        CreateAgentInput,
        "namespaceId"
      > & {
        nativeAdmin?: boolean;
        expectedConfigurationGeneration?: number;
      };
      if (nativeAdmin === true && expectedConfigurationGeneration === undefined) {
        throw failure(
          400,
          "INVALID_REQUEST",
          "Browser access setup requires expectedConfigurationGeneration.",
        );
      }
      validateWorkspaceSetup(input);
      const create = await controller.prepareCreateAgent(
        context.actorId,
        { ...input, namespaceId },
        options.resolveHarness,
        nativeAdmin === true
          ? { expectedGeneration: expectedConfigurationGeneration!, prepare: prepareBrowserAccess }
          : undefined,
      );
      const agent = await controller.transact(async (unit) => {
        const created = await create();
        await unit.audit.append(
          mutationEvent(
            { kind: "agent", id: created.id, namespaceId },
            {
              ...(input.platformDrivers !== undefined && {
                platformDrivers: (created.platformDrivers ?? []).map(runtimeAuditReference),
              }),
              ...(nativeAdmin === true && {
                browserAccess: true,
                preparedConfiguration: {
                  id: input.configurationId,
                  previousGeneration: expectedConfigurationGeneration,
                },
              }),
            },
          ),
        );
        return clientAgent(created);
      });
      reply.status(201).send({ data: agent, meta: { requestId: request.id } });
    },
    // Writes nothing and records no mutation: a refusal names the same rule createAgent would.
    async validateAgentCreate({ controller, context, reply, body, namespaceId }) {
      const input = body as Omit<ValidateAgentCreateInput, "namespaceId">;
      validateWorkspaceSetup(input);
      await controller.validateAgentCreate(
        context.actorId,
        { ...input, namespaceId },
        options.resolveHarness,
      );
      reply.header("cache-control", "no-store");
      reply.status(204).send();
    },
    // The schema is the same in every Namespace. Namespace read admits it, as it admits the
    // Namespace's permission answers the console reads beside it.
    async getAgentConfigurationSchema({
      controller,
      context,
      request,
      reply,
      namespaceId,
      setAuditReadTarget,
    }) {
      const namespace = await controller.getNamespace(context.actorId, namespaceId);
      setAuditReadTarget({ kind: "namespace", id: namespace.id, namespaceId: namespace.id });
      const { commit, schema, uiHints } = loadRuntimeConfigurationSchema();
      reply.send({
        data: { runtime: { commit }, schema, uiHints },
        meta: { requestId: request.id },
      });
    },
    async listAgents({ controller, context, request, reply, namespaceId }) {
      const agents = await controller.listAgents(context.actorId, namespaceId);
      reply.send({ data: agents.map(clientAgent), meta: { requestId: request.id } });
    },
    async getAgentProvisioning({ controller, context, request, reply, params, namespaceId }) {
      const workId = params.workId;
      if (!workId) {
        throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
      }
      const provisioned = await controller.getAgentProvisioning(
        context.actorId,
        namespaceId,
        workId,
      );
      reply.send({
        data: clientAgentProvisioning(provisioned.provisioning, namespaceId),
        meta: { requestId: request.id },
      });
    },
    async retryAgentProvisioning({
      controller,
      context,
      request,
      reply,
      params,
      namespaceId,
      mutationEvent,
    }) {
      const workId = params.workId;
      if (!workId) {
        throw failure(400, "INVALID_REQUEST", "The request does not match the operation contract.");
      }
      const provisioning = await controller.transact(async (unit) => {
        const retried = await controller.retryAgentProvisioning(
          context.actorId,
          namespaceId,
          workId,
        );
        await unit.audit.append(
          mutationEvent({
            kind: "agent",
            id: retried.provisioning.agentId ?? retried.provisioning.workId,
            namespaceId,
          }),
        );
        return retried.provisioning;
      });
      reply.status(202).send({
        data: clientAgentProvisioning(provisioning, namespaceId),
        meta: { requestId: request.id },
      });
    },
    async getAgent({
      controller,
      context,
      request,
      reply,
      params,
      namespaceId,
      setAuditReadTarget,
    }) {
      const agentId = params.agentId!;
      const agent = await controller.getAgentForBrowsing(context.actorId, namespaceId, agentId);
      setAuditReadTarget({ kind: "agent", id: agent.id, namespaceId: agent.namespaceId });
      reply.send({
        data: clientAgent(agent),
        meta: { requestId: request.id },
      });
    },
    async updateAgent({
      controller,
      context,
      request,
      reply,
      params,
      body,
      namespaceId,
      mutationEvent,
      transactIAM,
    }) {
      const agentId = params.agentId!;
      const update = body as Omit<UpdateAgentInput, "namespaceId" | "agentId">;
      // Standing approval changes hold the same session authority as an IAM policy write.
      const transact =
        update.repositoryStandingApproval === undefined
          ? controller.transact.bind(controller)
          : transactIAM;
      const save = await controller.prepareUpdateAgent(
        context.actorId,
        { ...update, namespaceId, agentId },
        options.resolveHarness,
      );
      const agent = await transact(async (unit) => {
        const updated = await save();
        await unit.audit.append(
          mutationEvent(
            { kind: "agent", id: updated.id, namespaceId },
            update.platformDrivers === undefined
              ? undefined
              : { platformDrivers: (updated.platformDrivers ?? []).map(runtimeAuditReference) },
          ),
        );
        return clientAgent(updated);
      });
      reply.send({ data: agent, meta: { requestId: request.id } });
    },
    async deleteAgent({ controller, context, request, reply, params, namespaceId, mutationEvent }) {
      const agentId = params.agentId!;
      const agent = await controller.transact(async (unit) => {
        const deleting = await controller.deleteAgent(context.actorId, namespaceId, agentId);
        await unit.audit.append(mutationEvent({ kind: "agent", id: deleting.id, namespaceId }));
        return clientAgent(deleting);
      });
      reply.status(202).send({ data: agent, meta: { requestId: request.id } });
    },
    async getAgentRuntimeImages({ controller, context, request, reply, params, namespaceId }) {
      const agentId = params.agentId!;
      const images = await controller.getAgentRuntimeImages(context.actorId, namespaceId, agentId);
      reply.send({ data: images, meta: { requestId: request.id } });
    },
    async getAgentHarnessStatus({ controller, context, request, reply, params, namespaceId }) {
      const agentId = params.agentId!;
      const status = await controller.getAgentHarnessStatus(context.actorId, namespaceId, agentId);
      reply.send({ data: status, meta: { requestId: request.id } });
    },
    async getAgentRuntimeCredentials({ controller, context, request, reply, params, namespaceId }) {
      const agentId = params.agentId!;
      const status = await controller.getAgentRuntimeCredentialStatus(
        context.actorId,
        namespaceId,
        agentId,
      );
      reply.send({ data: status, meta: { requestId: request.id } });
    },
    async provisionAgentRuntimeCredentials({
      controller,
      context,
      request,
      reply,
      params,
      body,
      namespaceId,
      mutationEvent,
    }) {
      const agentId = params.agentId!;
      options.requireCredentialCsrf(request);
      const status = await controller.transact(async (unit) => {
        const provisioned = await controller.provisionAgentRuntimeCredentials(
          context.actorId,
          namespaceId,
          agentId,
          body as AgentRuntimeCredentialsBody,
        );
        try {
          await unit.audit.append(mutationEvent({ kind: "agent", id: agentId, namespaceId }));
        } catch (error) {
          throw error instanceof AuditAppendUnavailableError
            ? error
            : new AuditAppendUnavailableError();
        }
        return provisioned;
      });
      reply.send({ data: status, meta: { requestId: request.id } });
    },
    async deployAgentFirst({
      controller,
      context,
      request,
      reply,
      params,
      namespaceId,
      mutationEvent,
    }) {
      try {
        const intent = request.body as FirstDeploymentIntent;
        const receipt = await controller.deployAgentFirst(
          context.actorId,
          {
            namespaceId,
            agentId: params.agentId!,
            development: intent.development,
            harnessOverrides: intent.harnessOverrides,
          },
          intent,
          options.resolveHarness,
          (admitted) => deploymentAudit(mutationEvent, admitted),
        );
        reply.status(202).send({ data: receipt, meta: { requestId: request.id } });
      } catch (error) {
        if (error instanceof NamespaceNotReadyError) {
          await options.rejectDeployment(request, context);
        }
        throw error;
      }
    },
    async recoverAgentFirstDeployment({
      controller,
      context,
      request,
      reply,
      params,
      namespaceId,
    }) {
      let harnessOverrides: DeployAgentInput["harnessOverrides"];
      const query = request.query as {
        development?: "true" | "false";
        harnessOverrides?: string;
        expectedPlatformDrivers?: string;
      };
      if (query.harnessOverrides !== undefined) {
        try {
          harnessOverrides = JSON.parse(query.harnessOverrides);
        } catch {
          throw failure(400, "INVALID_REQUEST", "Harness overrides must be JSON.");
        }
      }
      reply.header("cache-control", "no-store");
      let platform: Partial<FirstDeploymentIntent>;
      try {
        platform = {
          ...(query.expectedPlatformDrivers !== undefined && {
            expectedPlatformDrivers: JSON.parse(query.expectedPlatformDrivers),
          }),
        };
      } catch {
        throw failure(400, "INVALID_REQUEST", "Platform expectations must be JSON.");
      }
      if (
        platform.expectedPlatformDrivers !== undefined &&
        !Check(PlatformIds, platform.expectedPlatformDrivers)
      ) {
        throw failure(
          400,
          "INVALID_REQUEST",
          "Expected Platform Drivers must be a list of unique IDs.",
        );
      }
      const receipt = await controller.recoverAgentFirstDeployment(
        context.actorId,
        {
          namespaceId,
          agentId: params.agentId!,
          development: query.development === "true",
          harnessOverrides,
        },
        {
          ...platform,
          key: params.key!,
          expectedConfigurationId: params.expectedConfigurationId!,
          expectedGeneration: Number(params.expectedGeneration),
        },
      );
      reply.status(200).send({ data: receipt, meta: { requestId: request.id } });
    },
    async deployAgent({ controller, context, request, reply, params, namespaceId, mutationEvent }) {
      const agentId = params.agentId!;
      try {
        const body = request.body as DeployAgentInput | undefined;
        const admitted = await controller.deployAgentWithAuthorization(
          context.actorId,
          {
            namespaceId,
            agentId,
            development: body?.development,
            harnessOverrides: body?.harnessOverrides,
          },
          options.resolveHarness,
          (admitted) => deploymentAudit(mutationEvent, admitted),
        );
        const revision = clientRevision(admitted.revision);
        reply.status(202).send({ data: revision, meta: { requestId: request.id } });
      } catch (error) {
        if (error instanceof NamespaceNotReadyError) {
          await options.rejectDeployment(request, context);
        }
        throw error;
      }
    },
    async stopAgent({ controller, context, request, reply, params, namespaceId, mutationEvent }) {
      const agentId = params.agentId!;
      const { expectedActiveRevisionId } = request.query as AgentStopQuery;
      const stopped = await controller.transact(async (unit) => {
        const agent = await controller.stopAgent(
          context.actorId,
          namespaceId,
          agentId,
          expectedActiveRevisionId,
        );
        try {
          await unit.audit.append(mutationEvent({ kind: "agent", id: agentId, namespaceId }));
        } catch (error) {
          throw error instanceof AuditAppendUnavailableError
            ? error
            : new AuditAppendUnavailableError();
        }
        return clientAgent(agent);
      });
      reply.status(202).send({ data: stopped, meta: { requestId: request.id } });
    },
    async listAgentRevisions({ controller, context, request, reply, params, namespaceId }) {
      const agentId = params.agentId!;
      // The route schema admits only decimal limits 1-100 and `v1.<revision number>` cursors.
      const query = request.query as { limit?: string; cursor?: string };
      // Without a limit the page holds the default 50 revisions.
      const page = await controller.listRevisions(context.actorId, namespaceId, agentId, {
        limit: query.limit === undefined ? 50 : Number(query.limit),
        ...(query.cursor === undefined ? {} : { before: Number(query.cursor.slice(3)) }),
      });
      reply.send({
        data: page.revisions.map((summary) => ({
          id: summary.id,
          namespaceId: summary.namespaceId,
          agentId: summary.agentId,
          revision: summary.revision,
          development: summary.development,
          backendId: summary.backendId,
          configurationId: summary.configurationId,
          configurationGeneration: summary.configurationGeneration,
          platformDrivers: summary.platformDrivers ?? [],
          networkProxy: summary.networkProxy,
          harness: summary.harness,
          createdAt: summary.createdAt,
          deploymentStatus: summary.deploymentStatus,
          deploymentErrorCode: summary.deploymentErrorCode,
        })),
        meta: {
          requestId: request.id,
          nextCursor: page.nextBefore === undefined ? null : `v1.${page.nextBefore}`,
        },
      });
    },
    async getAgentRevision({
      controller,
      context,
      request,
      reply,
      params,
      namespaceId,
      setAuditReadTarget,
    }) {
      const agentId = params.agentId!;
      const revision = await controller.getRevisionForBrowsing(
        context.actorId,
        namespaceId,
        agentId,
        params.revisionId as string,
      );
      setAuditReadTarget({
        kind: "agent_revision",
        id: revision.id,
        namespaceId: revision.namespaceId,
      });
      reply.send({ data: clientRevision(revision), meta: { requestId: request.id } });
    },
    async getAgentDeployment({
      controller,
      context,
      request,
      reply,
      params,
      namespaceId,
      setAuditReadTarget,
    }) {
      const agentId = params.agentId!;
      const status = await controller.getDeploymentStatus(
        context.actorId,
        namespaceId,
        agentId,
        params.deploymentId as string,
      );
      setAuditReadTarget({
        kind: "agent_revision",
        id: status.deploymentId,
        namespaceId: status.namespaceId,
      });
      reply.send({ data: status, meta: { requestId: request.id } });
    },
    async diagnoseAgentDeployment({ controller, context, request, reply, params, namespaceId }) {
      const agentId = params.agentId!;
      const diagnostics = await controller.diagnoseAgentDeployment(
        context.actorId,
        namespaceId,
        agentId,
        params.deploymentId as string,
      );
      reply.send({ data: diagnostics, meta: { requestId: request.id } });
    },
  } satisfies ResourceHandlers;
}
