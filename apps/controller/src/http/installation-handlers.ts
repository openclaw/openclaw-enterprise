import type {
  BackendSummary,
  ChannelProviderDriver,
  ComputeDriver,
  ConfigurationDriver,
  Installation,
  OccApiRoute,
  SandboxDriver,
  SandboxNetworkGrant,
  SecretDriver,
} from "@openclaw-enterprise/contracts";
import {
  BOOTSTRAP_DEFAULT_NAMESPACE_NAME,
  type OpenClawController,
} from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import { dependencyUnavailable, failure } from "./errors.ts";
import type { CreateAuditEvent, RequireInstallationAdmin } from "./service-key-routes.ts";
import type { RequestContext } from "./types.ts";

export function clientCapabilities(
  capabilities: Installation["capabilities"],
  computeDriver: Readonly<ComputeDriver> | undefined,
  nativeAdminEnabled: boolean,
): Record<string, unknown> {
  const agentProvisioning = computeDriver?.agentProvisioning;
  return {
    ...capabilities,
    ...(nativeAdminEnabled ? { nativeAdmin: true } : {}),
    ...(agentProvisioning === undefined
      ? {}
      : {
          agentProvisioning: { executionModes: [...agentProvisioning.executionModes] },
        }),
  };
}

export function clientInstallation(
  installation: Readonly<Installation>,
  computeDriver: Readonly<ComputeDriver> | undefined,
  nativeAdminEnabled: boolean,
): Record<string, unknown> {
  const capabilities = clientCapabilities(
    installation.capabilities,
    computeDriver,
    nativeAdminEnabled,
  );
  return {
    id: installation.id,
    name: installation.name,
    createdAt: installation.createdAt,
    ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
  };
}

export interface InstallationHandlersDeps {
  readonly installationId: string;
  readonly getController: () => OpenClawController | undefined;
  readonly setController: (controller: OpenClawController) => void;
  readonly getCreateController: () =>
    ((installation: Installation) => OpenClawController) | undefined;
  readonly computeDriver: ComputeDriver | undefined;
  readonly configurationDriver: ConfigurationDriver | undefined;
  readonly secretDriver: SecretDriver | undefined;
  readonly channelDrivers: readonly ChannelProviderDriver[] | undefined;
  readonly sandboxDriver: SandboxDriver | undefined;
  readonly nativeAdminEnabled: boolean;
  readonly getBackendSummaries: () => readonly BackendSummary[] | undefined;
  readonly getObservabilityUrl: () => string | undefined;
  readonly requireInstallationAdmin: RequireInstallationAdmin;
  readonly event: CreateAuditEvent;
}

export interface BootstrapInstallationInput {
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly body: Record<string, unknown> | undefined;
}

export interface InstallationHandlerInput {
  readonly controller: OpenClawController;
  readonly body: Record<string, unknown> | undefined;
  readonly operation: OccApiRoute;
  readonly context: RequestContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
}

export function createInstallationHandlers(deps: InstallationHandlersDeps) {
  let bootstrapping = false;

  async function bootstrapInstallation({
    operation,
    context,
    request,
    reply,
    body,
  }: BootstrapInstallationInput): Promise<void> {
    if (deps.getController() || bootstrapping) {
      throw failure(409, "INSTALLATION_EXISTS", "The deployment already owns an Installation.");
    }
    bootstrapping = true;
    try {
      const { selected, target, decision } = await deps.requireInstallationAdmin(
        request,
        operation,
        context,
      );
      const createController = deps.getCreateController();
      if (!createController) {
        throw dependencyUnavailable();
      }
      const installation: Installation = {
        id: deps.installationId,
        name: body?.name as string,
        createdAt: new Date().toISOString(),
      };
      const created = createController(installation);
      created.registerDriver(selected);
      created.selectDriver("iam", selected.id);
      if (deps.computeDriver) {
        created.registerDriver(deps.computeDriver);
        created.selectDriver("compute", deps.computeDriver.id);
      }
      if (deps.configurationDriver) {
        created.registerDriver(deps.configurationDriver);
        created.selectDriver("configuration", deps.configurationDriver.id);
      }
      if (deps.secretDriver) {
        created.registerDriver(deps.secretDriver);
        created.selectDriver("secret", deps.secretDriver.id);
      }
      if (deps.channelDrivers) {
        created.installChannelDrivers(deps.channelDrivers);
      }
      if (deps.sandboxDriver) {
        created.registerDriver(deps.sandboxDriver);
        created.selectDriver("sandbox", deps.sandboxDriver.id);
      }
      await created.transact(
        async (unit) => {
          await created.initializeSandboxNetworkPolicyCeiling(context.actorId);
          await created.createNamespace(context.actorId, {
            name: BOOTSTRAP_DEFAULT_NAMESPACE_NAME,
          });
          await unit.audit.append(
            deps.event(operation, request, target, "bootstrap", context, decision.evidence),
          );
        },
        { readCommitted: true },
      );
      await created.applyIAMConfiguration();
      deps.setController(created);
      try {
        await created.prewarmAgentAuditCapturePolicy();
      } catch {
        /* Startup remains available if audit policy cannot be loaded. */
      }
      reply.status(201).send({
        data: clientInstallation(created.installation, deps.computeDriver, deps.nativeAdminEnabled),
        meta: { requestId: request.id },
      });
    } finally {
      bootstrapping = false;
    }
  }

  async function handle({
    body,
    controller,
    operation,
    context,
    request,
    reply,
  }: InstallationHandlerInput): Promise<boolean> {
    if (operation.operationId === "discoverInstallationConfigurations") {
      const configurations = await controller.discoverConfigurations(context.actorId, {
        scope: "installation",
      });
      reply.send({ data: { configurations }, meta: { requestId: request.id } });
      return true;
    }

    if (
      operation.operationId === "getInstallationAgentSystemPrompt" ||
      operation.operationId === "updateInstallationAgentSystemPrompt"
    ) {
      const data =
        operation.operationId === "getInstallationAgentSystemPrompt"
          ? await controller.getInstallationAgentSystemPrompt(context.actorId)
          : await controller.updateInstallationAgentSystemPrompt(
              context.actorId,
              body!.expectedVersion as number,
              body!.template as string | null,
              request.id,
            );
      reply.send({ data, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "validateInstallationSandboxNetworkPolicyCeiling") {
      const result = await controller.validateInstallationSandboxNetworkPolicyCeiling(
        context.actorId,
        body!.expectedVersion as number,
        body!.rules,
      );
      reply.send({ data: result, meta: { requestId: request.id } });
      return true;
    }
    if (
      operation.operationId === "getInstallationSandboxNetworkPolicyCeiling" ||
      operation.operationId === "updateInstallationSandboxNetworkPolicyCeiling"
    ) {
      const ceiling =
        operation.operationId === "getInstallationSandboxNetworkPolicyCeiling"
          ? await controller.getInstallationSandboxNetworkPolicyCeiling(context.actorId)
          : await controller.updateInstallationSandboxNetworkPolicyCeiling(
              context.actorId,
              body!.expectedVersion as number,
              body!.rules as readonly SandboxNetworkGrant[],
            );
      reply.send({ data: ceiling, meta: { requestId: request.id } });
      return true;
    }

    if (operation.operationId === "getInstallation") {
      reply.send({
        data: clientInstallation(
          await controller.getInstallation(context.actorId),
          deps.computeDriver,
          deps.nativeAdminEnabled,
        ),
        meta: { requestId: request.id },
      });
      return true;
    }

    if (operation.operationId === "getInstallationDeploymentInventory") {
      reply.send({
        data: await controller.getInstallationDeploymentInventory(context.actorId),
        meta: { requestId: request.id },
      });
      return true;
    }

    if (operation.operationId === "listBackends") {
      await deps.requireInstallationAdmin(request, operation, context);
      const backends = deps.getBackendSummaries();
      if (backends === undefined) {
        throw dependencyUnavailable();
      }
      reply.send({
        data: backends.map((backend) => ({ id: backend.id, type: backend.type })),
        meta: { requestId: request.id },
      });
      return true;
    }

    if (operation.operationId === "getObservability") {
      await deps.requireInstallationAdmin(request, operation, context);
      reply.send({
        data: { url: deps.getObservabilityUrl() ?? null },
        meta: { requestId: request.id },
      });
      return true;
    }

    return false;
  }

  return { bootstrapInstallation, handle };
}
