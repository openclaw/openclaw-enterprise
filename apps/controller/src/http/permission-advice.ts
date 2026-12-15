import {
  isServiceAccountHarnessAuth,
  type Agent,
  type AgentCallerPermissionsResponse,
  type NamespaceCallerPermissionsResponse,
  type PermissionAction,
  type ResourceRef,
} from "@openclaw-enterprise/contracts";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import type { Static } from "typebox";

interface PermissionAdviceContext {
  readonly controller: OpenClawController;
  readonly actorId: string;
  readonly namespaceId: string;
  readonly callerMay: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<boolean>;
}

type AgentPermissionAdviceContext = PermissionAdviceContext & {
  readonly agentId: string;
};

/**
 * The grants each Agent update checks on the sources the Agent binds now, besides its
 * Configuration's Secret bindings (`updateAgent`, finding 2441): operate on each listed
 * credential source and on a Secret or credential source Harness authentication, read on a
 * ServiceAccount one.
 */
function agentBoundSourceGrants(
  namespaceId: string,
  agent: Pick<Agent, "harnessAuth" | "credentialSources">,
): [PermissionAction, ResourceRef][] {
  const grants: [PermissionAction, ResourceRef][] = (agent.credentialSources ?? []).map(
    ({ sourceId }) => ["operate", { kind: "credential_source", namespaceId, id: sourceId }],
  );
  const harnessAuth = agent.harnessAuth;
  if (harnessAuth?.method === "credential_source") {
    grants.push(["operate", { kind: "credential_source", namespaceId, id: harnessAuth.sourceId }]);
  } else if (isServiceAccountHarnessAuth(harnessAuth)) {
    grants.push(["read", { kind: "service_account", namespaceId, id: harnessAuth.source.id }]);
  }
  return grants;
}

async function getNamespaceCallerPermissions({
  controller,
  actorId,
  namespaceId,
  installationId,
  callerMay,
}: PermissionAdviceContext & { readonly installationId: string }): Promise<
  Static<typeof NamespaceCallerPermissionsResponse>["data"]
> {
  await controller.getNamespace(actorId, namespaceId);
  // Targets match Namespace deletion, operationTarget() for creation, and
  // requireInstallationAdmin. The console reads this answer
  // instead of an Installation-only read, which the API audits when it is refused.
  const [namespaceDelete, agentCreate, installationAdminister, publishPlugins] = await Promise.all([
    callerMay(actorId, "delete", { kind: "namespace", id: namespaceId, namespaceId }),
    callerMay(actorId, "create", { kind: "agent", id: namespaceId, namespaceId }),
    callerMay(actorId, "administer", { kind: "installation", id: installationId }),
    callerMay(actorId, "publish_plugins", { kind: "namespace", id: namespaceId, namespaceId }),
  ]);
  return {
    publishPlugins,
    delete: namespaceDelete,
    agents: { create: agentCreate },
    installation: { administer: installationAdminister },
  };
}

async function getAgentCallerPermissions({
  controller,
  actorId,
  namespaceId,
  agentId,
  callerMay,
  callerDecision,
}: AgentPermissionAdviceContext & {
  readonly callerDecision: (
    actorId: string,
    action: PermissionAction,
    resource: ResourceRef,
  ) => Promise<{ allowed: boolean; restricted: boolean }>;
}): Promise<Static<typeof AgentCallerPermissionsResponse>["data"]> {
  // Route authorization already required Agent read; the read also proves the Agent
  // exists before the mutating actions are probed.
  const agent = await controller.getAgentForBrowsing(actorId, namespaceId, agentId);
  const target: ResourceRef = { kind: "agent", id: agentId, namespaceId };
  // The Agent read names its Configuration, so its update bit discloses nothing new.
  const configuration: ResourceRef = {
    kind: "configuration",
    id: agent.configurationId,
    namespaceId,
  };
  // The Agent's network policy and its suggestions authorize read on the Agent's own
  // sandbox_policy resource, which no other answer covers; the console skips both reads
  // for a caller without it (finding 2454).
  const sandboxPolicy: ResourceRef = {
    kind: "sandbox_policy",
    id: `sbp_${agentId.slice(4)}`,
    namespaceId,
  };
  const [
    [
      update,
      deploy,
      operate,
      remove,
      // Native admin UI access authorizes Agent administer on the exact Agent, so the console
      // skips its audited probe for a caller without it.
      administer,
      configurationUpdate,
      configurationRead,
      sandboxPolicyRead,
    ],
    readLogsDecision,
  ] = await Promise.all([
    Promise.all([
      callerMay(actorId, "update", target),
      callerMay(actorId, "deploy", target),
      callerMay(actorId, "operate", target),
      callerMay(actorId, "delete", target),
      callerMay(actorId, "administer", target),
      callerMay(actorId, "update", configuration),
      callerMay(actorId, "read", configuration),
      callerMay(actorId, "read", sandboxPolicy),
    ]),
    callerDecision(actorId, "read_logs", target),
  ]);
  // Log text authorizes Agent read_logs or, without a Restriction on read_logs, Agent
  // administer in its place, as the runtime log read decides it. The console skips that
  // audited read for a caller without either (finding D758).
  const readLogs = readLogsDecision.allowed || (!readLogsDecision.restricted && administer);
  // One IAM call per distinct grant, shared by the answers below. A Secret bound to several
  // names is one decision.
  const decisions = new Map<string, Promise<boolean>>();
  const decide = (action: PermissionAction, resource: ResourceRef) => {
    const key = JSON.stringify([action, resource.kind, resource.namespaceId, resource.id]);
    let decision = decisions.get(key);
    if (decision === undefined) {
      decision = callerMay(actorId, action, resource);
      decisions.set(key, decision);
    }
    return decision;
  };
  const callerMayAll = async (grants: readonly [PermissionAction, ResourceRef][]) =>
    (await Promise.all(grants.map(([action, resource]) => decide(action, resource)))).every(
      Boolean,
    );
  // An editor can replace a denied binding. A deployer needs access to every
  // saved binding. Both must be able to read the Configuration to see names.
  const mayReportDeniedBindings = configurationRead && (configurationUpdate || deploy);
  const boundSources: [string, ResourceRef][] =
    mayReportDeniedBindings || (configurationRead && update)
      ? Object.entries(
          await controller.getConfigurationSecretBindingSources(
            actorId,
            namespaceId,
            agent.configurationId,
          ),
        )
      : [];
  const bindingGrants = boundSources.map(([, source]): [PermissionAction, ResourceRef] => [
    "operate",
    source,
  ]);
  const configurationSecretsOperateDeniedBindings = mayReportDeniedBindings
    ? (
        await Promise.all(
          boundSources.map(async ([name, source]) =>
            (await decide("operate", source)) ? [] : [name],
          ),
        )
      )
        .flat()
        .sort()
    : [];
  const configurationSecretsOperate =
    configurationUpdate &&
    configurationRead &&
    configurationSecretsOperateDeniedBindings.length === 0;
  // An Agent update needs Configuration read and checks the sources the Agent binds now,
  // which the Agent read shows. Unreadable saved settings leave it unanswered.
  const agentSourcesOperate =
    update &&
    configurationRead &&
    !("configurationReadError" in agent) &&
    (await callerMayAll([...bindingGrants, ...agentBoundSourceGrants(namespaceId, agent)]));
  const modelDelivery = update || deploy ? controller.modelDeliveryForAgent() : undefined;
  return {
    ...(modelDelivery && { modelDelivery }),
    update,
    deploy,
    operate,
    delete: remove,
    administer,
    configurationUpdate,
    configurationRead,
    configurationSecretsOperate,
    configurationSecretsOperateDeniedBindings,
    agentSourcesOperate,
    deployGrantsSources: controller.deployGrantsAgentSources(),
    sandboxPolicyRead,
    readLogs,
  };
}

// One request answers every probe from one policy snapshot, not one load per probe.
function inSnapshot<Context extends PermissionAdviceContext, Result>(
  advice: (context: Context) => Promise<Result>,
): (context: Context) => Promise<Result> {
  return (context) => context.controller.readSnapshot(() => advice(context));
}

export const permissionAdvice = {
  getNamespaceCallerPermissions: inSnapshot(getNamespaceCallerPermissions),
  getAgentCallerPermissions: inSnapshot(getAgentCallerPermissions),
};
