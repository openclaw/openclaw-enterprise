import assert from "node:assert/strict";
import test from "node:test";
import {
  administrator,
  fixture,
  grantFixtureRole,
  installation,
} from "./configuration-occ-fixture.ts";
import { resolveApprovedHarness as resolveApprovedDevelopmentHarness } from "../../apps/controller/src/composition/production-harness.ts";
import type {
  Agent,
  AgentRevision,
  AuditEvent,
  CredentialProxyDriver,
  CredentialUpdateNotification,
  Namespace,
  CredentialSource,
  TokenServiceDriver,
} from "../../packages/contracts/src/index.ts";
import { createAgentCredentialRetry } from "../../packages/occ/src/agent-credential-retry.ts";
import type { ControllerAuthority } from "../../packages/occ/src/controller-authority.ts";
import type { InstalledDriver } from "../../packages/occ/src/installed-driver.ts";
import type { PlatformUnitOfWork } from "../../packages/occ/src/ports/platform-unit-of-work.ts";
import {
  DependencyUnavailableError,
  ResourceStateConflictError,
  type UpdateAgentInput,
  type CreateAgentInput,
} from "../../packages/occ/src/index.ts";
import { registerAndSelectDrivers } from "../helpers/development.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { refusedAnswer } from "../helpers/refusal-answers.ts";
import { GATEWAY_MANAGED_MODE_DENIED } from "../helpers/refusal-text.mjs";

export function registerAgentAdmissionCases(): void {
  test("deployment freezes and persists the Compute Driver's admission decision", async () => {
    const { agent, compute, controller, namespace, state } = await fixture();
    let decision = "peer-one";
    compute.admitRevision = (draft) => {
      assert.equal(Object.isFrozen(draft), true);
      assert.equal(Object.isFrozen(draft.configuration), true);
      assert.equal(Object.isFrozen(draft.compute), true);
      return decision;
    };
    const revision = await controller.deployAgent(
      administrator,
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    );
    decision = "peer-two";
    const stored = await state.read((view) =>
      view.revisions.findRevision(namespace.id, agent.id, revision.id),
    );
    assert.ok(stored);
    assert.equal(stored.compute.admission, "peer-one");
  });

  test("partial Agent updates keep completed workspace topology unless its Configuration or mode changes", async () => {
    const { controller, iamState, namespace, state } = await fixture();
    grantFixtureRole(iamState, administrator, {
      id: "managed-mode-administrator",
      permissions: { installation: ["administer"] },
      resource: { kind: "installation", id: installation.id },
    });
    // Use the production Driver's workspace admission rules without a cluster client.
    const compute = createTestKubernetesComputeDriver("partial-update-compute", {
      gatewayRuntime: true,
    });
    registerAndSelectDrivers(controller, [compute]);
    const base = createHarnessConfiguration("openclaw", "gpt-4.1");
    const values = {
      ...base,
      agents: { defaults: { ...base.agents.defaults, workspace: "/home/node/workspace" } },
    };
    const configuration = await controller.createConfiguration(administrator, {
      namespaceId: namespace.id,
      kind: "agent",
      values,
    });
    const agent = await controller.createAgent(
      administrator,
      {
        namespaceId: namespace.id,
        name: "Partial update workspace",
        configurationId: configuration.id,
        executionMode: "dedicated",
        initialWorkspaceFiles: { "USER.md": "Synthetic workspace owner" },
      },
      resolveApprovedDevelopmentHarness,
    );
    // Retain the metadata a successful initial deployment leaves, with no staged bytes.
    const setup = await state.read((view) => view.workspaceSetups.find(namespace.id, agent.id));
    assert.ok(setup);
    await state.transact((unit) => unit.workspaceSetups.complete(namespace.id, agent.id, setup.id));
    const identity = { namespaceId: namespace.id, agentId: agent.id };
    const update = (body: Omit<UpdateAgentInput, "namespaceId" | "agentId">) =>
      controller.updateAgent(
        administrator,
        {
          ...identity,
          ...body,
        },
        resolveApprovedDevelopmentHarness,
      );
    const workspaceError = {
      name: "ConfigurationHarnessError",
      message: /^Configuration setting agents\.defaults\.workspace must be /u,
    };
    // The same Configuration's workspace is valid only for dedicated execution.
    await assert.rejects(
      update({ gatewayManagedMode: false, executionMode: "embedded" }),
      workspaceError,
    );
    const edited = structuredClone(values);
    edited.agents.defaults.workspace = "/srv/experiment";
    await controller.updateConfiguration(administrator, {
      namespaceId: namespace.id,
      configurationId: configuration.id,
      values: edited,
    });
    // A later Configuration edit may break deployment without locking unrelated Agent edits.
    for (const body of [
      { configurationId: configuration.id, gatewayManagedMode: false },
      { gatewayManagedMode: true },
      { gatewayManagedMode: false, executionMode: agent.executionMode },
    ]) {
      const saved = await update(body);
      assert.equal(saved.gatewayManagedMode, body.gatewayManagedMode);
      assert.equal(saved.configurationId, configuration.id);
      assert.equal(saved.executionMode, agent.executionMode);
    }
    const other = await controller.createConfiguration(administrator, {
      namespaceId: namespace.id,
      kind: "agent",
      values: edited,
    });
    await assert.rejects(update({ configurationId: other.id }), workspaceError);
    const saved = await controller.getAgent(administrator, namespace.id, agent.id);
    assert.equal(saved.configurationId, configuration.id);
    assert.equal(saved.executionMode, agent.executionMode);
    assert.equal(saved.gatewayManagedMode, false);
  });

  test("a new Agent's Gateway managed mode defaults to what the selected Compute Driver enforces", async () => {
    const { configuration, controller, iamState, namespace } = await fixture();
    const create = (name: string, extra: Pick<CreateAgentInput, "gatewayManagedMode"> = {}) =>
      controller.createAgent(administrator, {
        namespaceId: namespace.id,
        name,
        configurationId: configuration.id,
        ...extra,
      });
    const unsupported = {
      name: "ConfigurationHarnessError",
      message: "Agent setting gatewayManagedMode is not supported by the selected Compute Driver.",
    };
    // Kubernetes without a Gateway runtime cannot apply managed mode (finding 2676). The default
    // is off, which needs no Installation administer: there is nothing to opt out of.
    registerAndSelectDrivers(controller, [createTestKubernetesComputeDriver("no-gateway-runtime")]);
    const unmanaged = await create("No Gateway runtime");
    assert.equal(unmanaged.gatewayManagedMode, false);
    // Asking for it is refused at save and in the create preflight, not at the next deploy.
    await assert.rejects(
      create("Managed without runtime", { gatewayManagedMode: true }),
      unsupported,
    );
    await assert.rejects(
      controller.validateAgentCreate(administrator, {
        namespaceId: namespace.id,
        configuration: { kind: "agent", values: configuration.values },
        gatewayManagedMode: true,
      }),
      unsupported,
    );
    // Turning it on later is an Installation administrator's change, refused for the same reason.
    grantFixtureRole(iamState, administrator, {
      id: "managed-mode-administrator",
      permissions: { installation: ["administer"] },
      resource: { kind: "installation", id: installation.id },
    });
    await assert.rejects(
      controller.updateAgent(administrator, {
        namespaceId: namespace.id,
        agentId: unmanaged.id,
        gatewayManagedMode: true,
      }),
      unsupported,
    );
    // With a Gateway runtime the Driver enforces managed mode, so it is on by default.
    registerAndSelectDrivers(controller, [
      createTestKubernetesComputeDriver("gateway-runtime", { gatewayRuntime: true }),
    ]);
    assert.equal((await create("Gateway runtime")).gatewayManagedMode, true);
  });

  test("only an Installation administrator opts an Agent out of Gateway managed mode or changes it later", async () => {
    const { configuration, controller, iamState, namespace } = await fixture();
    // This fixture's administrator holds Agent create and update in the Namespace but not
    // Installation administer: the managed-mode member persona.
    const member = administrator;
    const installationAdministrator = "principal-configuration-installation-administrator";
    iamState.identities.push({
      kind: "principal",
      id: installationAdministrator,
      issuer: "configuration-conformance",
      subject: installationAdministrator,
    });
    grantFixtureRole(iamState, installationAdministrator, {
      id: "managed-mode-installation-administrator",
      permissions: {
        installation: ["administer"],
        agent: ["create", "read", "update"],
        configuration: ["read"],
      },
    });
    // The denial names the one field that needs the grant (finding 2691).
    const denied = { status: 403, code: "FORBIDDEN", message: GATEWAY_MANAGED_MODE_DENIED };
    const refused = (work: () => Promise<unknown>) =>
      refusedAnswer(work, { actorId: member, requested: () => false });
    const create = (principalId: string, name: string, mode: boolean | undefined) =>
      controller.createAgent(principalId, {
        namespaceId: namespace.id,
        name,
        configurationId: configuration.id,
        ...(mode === undefined ? {} : { gatewayManagedMode: mode }),
      });
    const validate = (mode: boolean | undefined) =>
      controller.validateAgentCreate(member, {
        namespaceId: namespace.id,
        name: "Managed mode preflight",
        configuration: { kind: "agent", values: configuration.values },
        ...(mode === undefined ? {} : { gatewayManagedMode: mode }),
      });

    // Opting out at create, or in its preflight, is the Installation administrator's decision.
    assert.deepEqual(await refused(() => create(member, "Member opt-out", false)), denied);
    assert.deepEqual(await refused(() => validate(false)), denied);
    // The default and an explicit on need only the Agent create grant.
    await validate(undefined);
    await validate(true);
    assert.equal((await create(member, "Member default", undefined)).gatewayManagedMode, true);
    assert.equal((await create(member, "Member explicit on", true)).gatewayManagedMode, true);

    // Once an Installation administrator turns it off, turning it back on is a change too.
    const optedOut = await create(installationAdministrator, "Administrator opt-out", false);
    assert.equal(optedOut.gatewayManagedMode, false);
    const identity = { namespaceId: namespace.id, agentId: optedOut.id };
    assert.deepEqual(
      await refused(() =>
        controller.updateAgent(member, { ...identity, gatewayManagedMode: true }),
      ),
      denied,
    );
    // Sending the saved value changes nothing, so the member's ordinary update grant suffices.
    const unchanged = await controller.updateAgent(member, {
      ...identity,
      gatewayManagedMode: false,
    });
    assert.equal(unchanged.gatewayManagedMode, false);
    const enabled = await controller.updateAgent(installationAdministrator, {
      ...identity,
      gatewayManagedMode: true,
    });
    assert.equal(enabled.gatewayManagedMode, true);
  });

  test("pushAgentCredentials scopes recipient, guards input immutability, and respects requiresRuntimeRetirementForStaticUpdate", async () => {
    const namespaceId = "ns_retry_scoping";
    const agentId = "agt_retry_target";
    const revisionId = "rev_retry_target";
    const otherRevisionId = "rev_retry_other";
    const tokenServiceInstanceId = "tsi_retry_test";
    const staticSourceId = "cs_retry_static";
    const oauthSourceId = "cs_retry_oauth";
    const githubSourceId = "cs_retry_github";
    const driverRef = {
      id: "proxy-driver",
      implementation: "test/proxy",
      configurationId: "cfg_proxy",
    };
    const namespace = {
      id: namespaceId,
      installationId: installation.id,
      name: "retry-scoping",
      status: "ready",
      createdAt: "2026-12-09T00:00:00.000Z",
    } as unknown as Namespace;
    const agent = {
      id: agentId,
      namespaceId,
      name: "target-agent",
      status: "active",
      desiredRuntimeState: "running",
      activeRevisionId: revisionId,
      servicePrincipalId: "prn_agent_target",
    } as unknown as Agent;
    const routes = ["model", "oauth", "repository"].map((name) => ({
      binary: "/usr/bin/node",
      host: name + ".example.org",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/status" },
    }));
    const revision = {
      id: revisionId,
      namespaceId,
      agentId,
      harnessAuth: {
        method: "credential_source",
        sourceId: staticSourceId,
      },
      credentialDeployment: {
        proxyDriverId: driverRef.id,
        driver: driverRef,
        bindings: [
          {
            bindingRef: "model",
            sourceRef: { kind: "credential_source", namespaceId, id: staticSourceId },
            consumer: { kind: "model", providerId: "openai" },
            projection: { environment: "OPENAI_API_KEY" },
          },
          {
            bindingRef: `credential_source:${oauthSourceId}`,
            sourceRef: { kind: "credential_source", namespaceId, id: oauthSourceId },
            consumer: { kind: "credential_source" },
            projection: { environment: "OAUTH_TOKEN" },
          },
          {
            bindingRef: "repository",
            sourceRef: { kind: "credential_source", namespaceId, id: githubSourceId },
            consumer: { kind: "repository" },
            projection: { environment: "GITHUB_TOKEN" },
          },
        ].map((binding, index) => ({
          ...binding,
          injectionPolicy: {
            allowedRequests: [{ ...routes[index], presentation: { header: "authorization" } }],
          },
        })),
        networkAccessPolicy: { allowed: routes },
      },
      credentialSources: [
        { sourceId: staticSourceId, sourceType: "static", tokenServiceInstanceId },
        { sourceId: oauthSourceId, sourceType: "oauth2-refresh-token", tokenServiceInstanceId },
        {
          sourceId: githubSourceId,
          sourceType: "github-app-installation",
          tokenServiceInstanceId,
        },
      ],
    } as unknown as AgentRevision;

    const sourcesById = new Map<string, CredentialSource>([
      [
        staticSourceId,
        {
          id: staticSourceId,
          namespaceId,
          name: "Static model",
          tokenServiceInstanceId,
          state: "ready",
          type: "static",
          config: {},
          lifecycleConfig: { settings: {} },
          createdAt: "2026-12-09T00:00:00.000Z",
        } as unknown as CredentialSource,
      ],
      [
        oauthSourceId,
        {
          id: oauthSourceId,
          namespaceId,
          name: "Rotating OAuth",
          tokenServiceInstanceId,
          state: "ready",
          type: "oauth2-refresh-token",
          createdAt: "2026-12-09T00:00:00.000Z",
        } as unknown as CredentialSource,
      ],
      [
        githubSourceId,
        {
          id: githubSourceId,
          namespaceId,
          name: "Rotating GitHub",
          tokenServiceInstanceId,
          state: "ready",
          type: "github-app-installation",
          createdAt: "2026-12-09T00:00:00.000Z",
        } as unknown as CredentialSource,
      ],
    ]);

    const notifications: CredentialUpdateNotification[] = [];
    const authorizedSourceIds: string[] = [];
    const audited: AuditEvent[] = [];
    let mutateDeliveredNotification = false;
    let requireRetirementForStaticUpdate = true;
    let refuseStaticDelivery = true;
    let resolutionFailureSourceId: string | undefined;
    let currentAgent = agent;
    let currentRevision = revision;

    const baseProxy = {
      capability: "credential_proxy" as const,
      id: driverRef.id,
      implementation: driverRef.implementation,
      async deployProxy() {
        return {};
      },
      async configureDeployment() {
        return { credentialProjections: [] };
      },
      async getDeploymentStatus() {
        return { state: "ready" as const };
      },
      async removeDeployment() {},
      async retireSource() {},
      async notifyCredentialUpdated(
        notification: CredentialUpdateNotification,
        resolveCredential: () => Promise<{ credential: string; version: string }>,
        signal: AbortSignal,
      ) {
        signal.throwIfAborted();
        notifications.push({
          sourceRef: { ...notification.sourceRef },
          ...(notification.recipient ? { recipient: { ...notification.recipient } } : {}),
        });
        if (mutateDeliveredNotification) {
          (notification.sourceRef as { id: string }).id = "cs_mutated";
          if (notification.recipient) {
            (notification.recipient as { agentId: string; revisionId: string }).agentId =
              "agt_mutated";
            (notification.recipient as { agentId: string; revisionId: string }).revisionId =
              "rev_mutated";
          }
        }
        if (refuseStaticDelivery && notification.sourceRef.id === staticSourceId) {
          throw new Error("Stop execution before replacing static credential.");
        }
        await resolveCredential();
      },
    };
    const proxyOwner = {
      ref: driverRef,
      require: (): CredentialProxyDriver => ({
        ...baseProxy,
        ...(requireRetirementForStaticUpdate
          ? { requiresRuntimeRetirementForStaticUpdate: true as const }
          : {}),
      }),
    } as unknown as InstalledDriver;
    const tokenService = {
      async resolveCredential(instance: { sourceRef: { id: string } }, signal: AbortSignal) {
        signal.throwIfAborted();
        assert.notEqual(instance.sourceRef.id, "cs_mutated");
        if (instance.sourceRef.id === resolutionFailureSourceId) {
          throw new Error("expired token");
        }
        return { credential: "synthetic-token-123456", version: "v1" };
      },
    } as unknown as TokenServiceDriver;

    const unitOfWork = {
      namespaces: { lockNamespace: async () => namespace },
      agents: { lockAgent: async () => currentAgent },
      revisions: { findRevision: async () => currentRevision },
      credentialSources: {
        listCredentialWithdrawals: async () => [],
        lockCredentialSource: async (_ns: string, id: string) => sourcesById.get(id),
      },
      audit: {
        append: async (event: AuditEvent) => {
          audited.push(event);
        },
      },
    } as unknown as PlatformUnitOfWork;

    const authority = {
      holdAuthority: async () => {},
      authorize: async (
        _principal: string,
        action: string,
        resource: { kind: string; id?: string },
      ) => {
        if (action === "update" && resource.kind === "credential_source" && resource.id) {
          authorizedSourceIds.push(resource.id);
        }
      },
      authorizeAgentPrincipal: async () => {},
    } as unknown as Pick<
      ControllerAuthority,
      "authorize" | "authorizeAgentPrincipal" | "holdAuthority"
    >;

    const retry = createAgentCredentialRetry({
      transactions: {
        requireIndependentMutation: () => {},
        transact: async (work) => work(unitOfWork),
      },
      authority,
      proxyOwner: () => proxyOwner,
      tokenService: () => tokenService,
      timeoutMs: 5_000,
    });
    const audit = {
      started: () => ({ action: "started" }) as unknown as AuditEvent,
      empty: () => ({ action: "empty" }) as unknown as AuditEvent,
      result: (result: unknown) => ({ action: "result", result }) as unknown as AuditEvent,
    };

    // (1) When requiresRuntimeRetirementForStaticUpdate === true, sources: "all" skips static Sources,
    // pushes only rotating Sources with recipient, and guards against mutation of notification fields.
    mutateDeliveredNotification = true;
    resolutionFailureSourceId = githubSourceId;
    const allBox = await retry.pushAgentCredentials(
      administrator,
      { namespaceId, agentId, sources: "all" },
      audit,
    );
    mutateDeliveredNotification = false;
    resolutionFailureSourceId = undefined;
    assert.deepEqual(allBox, [
      { sourceId: oauthSourceId, outcome: "succeeded" },
      { sourceId: githubSourceId, outcome: "resolution_failed" },
    ]);
    assert.deepEqual(authorizedSourceIds, [oauthSourceId, githubSourceId]);
    assert.deepEqual(notifications, [
      {
        sourceRef: { kind: "credential_source", namespaceId, id: oauthSourceId },
        recipient: { agentId, revisionId },
      },
      {
        sourceRef: { kind: "credential_source", namespaceId, id: githubSourceId },
        recipient: { agentId, revisionId },
      },
    ]);

    // (2) Explicit sources: [staticSourceId] still attempts delivery and reports delivery_failed.
    notifications.length = 0;
    authorizedSourceIds.length = 0;
    const explicitStatic = await retry.pushAgentCredentials(
      administrator,
      { namespaceId, agentId, sources: [staticSourceId] },
      audit,
    );
    assert.deepEqual(explicitStatic, [{ sourceId: staticSourceId, outcome: "delivery_failed" }]);
    assert.deepEqual(authorizedSourceIds, [staticSourceId]);
    assert.deepEqual(notifications, [
      {
        sourceRef: { kind: "credential_source", namespaceId, id: staticSourceId },
        recipient: { agentId, revisionId },
      },
    ]);

    // (3) Proxies without requiresRuntimeRetirementForStaticUpdate (e.g. OpenShell) still push static Sources on "all".
    requireRetirementForStaticUpdate = false;
    refuseStaticDelivery = false;
    notifications.length = 0;
    authorizedSourceIds.length = 0;
    const allOpenShell = await retry.pushAgentCredentials(
      administrator,
      { namespaceId, agentId, sources: "all" },
      audit,
    );
    assert.deepEqual(allOpenShell, [
      { sourceId: staticSourceId, outcome: "succeeded" },
      { sourceId: oauthSourceId, outcome: "succeeded" },
      { sourceId: githubSourceId, outcome: "succeeded" },
    ]);
    assert.deepEqual(authorizedSourceIds, [staticSourceId, oauthSourceId, githubSourceId]);
    assert.equal(notifications.length, 3);
    assert.ok(
      notifications.every(
        (n) => n.recipient?.agentId === agentId && n.recipient?.revisionId === revisionId,
      ),
    );

    // (4) Stopped Agent and mismatched active revision identity are rejected before notifying Proxy.
    notifications.length = 0;
    currentAgent = { ...agent, desiredRuntimeState: "stopped" } as unknown as Agent;
    await assert.rejects(
      () =>
        retry.pushAgentCredentials(administrator, { namespaceId, agentId, sources: "all" }, audit),
      ResourceStateConflictError,
    );
    assert.equal(notifications.length, 0);

    currentAgent = agent;
    currentRevision = { ...revision, id: otherRevisionId } as unknown as AgentRevision;
    await assert.rejects(
      () =>
        retry.pushAgentCredentials(administrator, { namespaceId, agentId, sources: "all" }, audit),
      DependencyUnavailableError,
    );
    assert.equal(notifications.length, 0);
    assert.ok(audited.length > 0);
  });
}
