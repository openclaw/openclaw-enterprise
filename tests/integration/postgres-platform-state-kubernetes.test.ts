import { waitFor } from "../helpers/wait-for.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test, type TestContext, type TestOptions } from "node:test";

import type { ControllerWorkerOptions } from "../../apps/controller/src/worker.ts";
import type {
  AgentAuditPage,
  AgentDeploymentStatusResponse,
  AgentListResponse,
  AgentReadResponse,
  AgentRevisionListResponse,
  AgentRevisionReadResponse,
  AgentRevisionResponse,
  AgentRevisionSummaryWire,
  AgentResponse,
  AuditEvent,
  ConfigurationResponse,
  IAMRoleResponse,
  InstallationResponse,
  NamespaceResponse,
} from "../../packages/contracts/src/index.ts";
import type { ControllerWork } from "../../packages/occ/src/index.ts";
import type { Pool } from "pg";
import {
  adminEmail,
  admitted,
  caseDatabasesAvailable,
  cleanupKubernetesNamespaces,
  createConfiguration,
  createKubernetesConfiguredAgent,
  createKubernetesModelBinding,
  defaultAgentConfigurationValues,
  grantTenantAccess,
  pollUntil,
  prepareCaseDatabase,
  request,
  requiresPostgresAndKubernetesConfiguration,
  startKubernetesController,
  startKubernetesWorker,
  updateConfiguration,
  waitForNamespaceReady,
  type KubernetesFixtureAgent,
} from "../helpers/postgres-platform-state.ts";
import { signInWithEmailPassword } from "../helpers/auth-session.ts";
import { createConsoleFixtureTransport } from "../helpers/console-fixture-transport.ts";
import { jsonLines } from "../helpers/json-lines.ts";
import { stopProcess } from "../helpers/stop-process.mjs";
import { servedAs } from "../helpers/agent-identity.ts";

type WorkerEvent = Parameters<NonNullable<ControllerWorkerOptions["emit"]>>[0];
type NamespaceCompletion = WorkerEvent & {
  event: "worker.completed";
  operation: "namespace.ensure";
  namespaceId: string;
};

async function persistedModel(pool: Pool, sourceId: string) {
  const {
    rows: [owner],
  } = await pool.query<{ token_service_instance_id: string }>(
    "SELECT token_service_instance_id FROM occ.credential_sources WHERE id=$1",
    [sourceId],
  );
  assert.ok(owner);
  const source = {
    sourceId,
    tokenServiceInstanceId: owner.token_service_instance_id,
    sourceType: "static",
  };
  return { harness_auth: { method: "credential_source", sourceId }, credential_sources: [source] };
}

type Revision = AgentRevisionResponse["data"];
type Configuration = ConfigurationResponse["data"];
type Namespace = NamespaceResponse["data"];
type Installation = InstallationResponse["data"];
interface PersistedRevisionSpec {
  compute: { admission: string };
}

interface NamespaceWorkRow {
  namespace_id: string;
  namespace_target: NonNullable<ControllerWork["namespaceTarget"]> | null;
  state: ControllerWork["state"];
}

interface CountRow {
  count: number;
}

// Revision lists return summaries, newest first (finding 1323), each with its deployment's
// status. An activated revision's deployment is finishing or has finished, with no error.
const revisionSummary = (
  revision: Revision,
  deploymentStatus: AgentRevisionSummaryWire["deploymentStatus"],
): AgentRevisionSummaryWire => ({
  id: revision.id,
  namespaceId: revision.namespaceId,
  agentId: revision.agentId,
  platformDrivers: revision.platformDrivers ?? [],
  development: revision.development,
  revision: revision.revision,
  backendId: revision.backendId,
  configurationId: revision.configurationId,
  configurationGeneration: revision.configurationGeneration,
  harness: revision.harness,
  createdAt: revision.createdAt,
  deploymentStatus,
  deploymentErrorCode: null,
});
// Compute admission is private in HTTP responses. Check its durable format separately,
// while retaining the exact API-visible Driver identity in the complete snapshot assertion.
const persistedCompute = (spec: PersistedRevisionSpec, selection: Revision["compute"]) => {
  assert.match(spec.compute.admission, /^model-provider:v1:[a-f0-9]{64}:$/);
  return { ...selection, admission: spec.compute.admission };
};
const activatedStatuses = (listed: AgentRevisionListResponse["data"]) =>
  listed.map(({ deploymentStatus }) => {
    assert.ok(
      deploymentStatus === "running" || deploymentStatus === "succeeded",
      `deployment status ${deploymentStatus}`,
    );
    return deploymentStatus;
  });

// Each case owns a database (prepareCaseDatabase), so its own Installation, and its own scoped
// controller identity, platform namespace, ClusterRoles and binding (named from a random hash).
// Its tenant namespaces are named from random Namespace IDs; it deletes the ones it creates,
// and the one its bootstrap default Namespace gets stays until the lane deletes the cluster.
// Its API and worker connect only to its database, so neither claims another case's work,
// and every count and row a case asserts is its own. Nothing cluster-scoped is shared beyond
// what the lane's other files already use at the same time, so under the CI runner the cases
// run two at a time (the describe at the end of this file).
const ownDatabase = { lane: "k3d-fixture-state", testFile: import.meta.url };
type StateCase = [name: string, options: TestOptions, run: (context: TestContext) => Promise<void>];
const cases: StateCase[] = [];
const stateCase = (...definition: StateCase) => cases.push(definition);

stateCase(
  "real OCC subprocesses retain Installation, Namespace, Agent, IAM, audit, and work after restart",
  requiresPostgresAndKubernetesConfiguration,
  async (context) => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: await prepareCaseDatabase(context, ownDatabase) });
    context.after(() => pool.end());

    const first = await startKubernetesController(context);
    const existing = await request<Installation>(first, "GET", "/installation");
    let installation: Installation;
    if (existing.status === 200) {
      installation = existing.data;
    } else {
      assert.equal(existing.status, 404);
      const created = await request<Installation>(first, "POST", "/installation/bootstrap", {
        name: "PostgreSQL restart integration",
      });
      assert.equal(created.status, 201);
      // The read adds the capabilities derived from the selected Drivers (#2670).
      const read = await request<Installation>(first, "GET", "/installation");
      assert.equal(read.status, 200);
      assert.equal(read.data.id, created.data.id);
      installation = read.data;
    }

    const namespace = await request<Namespace>(first, "POST", "/namespaces", {
      name: `restart-${randomUUID()}`,
    });
    assert.equal(namespace.status, 201);
    assert.equal(Object.hasOwn(namespace.data, "installationId"), false);
    cleanupKubernetesNamespaces(context, [namespace.data.id]);

    const initialWorker = await startKubernetesWorker(context);
    // The worker has created the Kubernetes namespace but cannot reconcile tenant resources
    // until its tenant-local RoleBinding exists. Inspect only this Namespace's own pass.
    const completion = (output: string, matches: (event: WorkerEvent) => boolean) => {
      const events: WorkerEvent[] = jsonLines(output, { lenient: true });
      return events.find(
        (line): line is NamespaceCompletion =>
          line.event === "worker.completed" &&
          line.operation === "namespace.ensure" &&
          line.namespaceId === namespace.data.id &&
          matches(line),
      );
    };
    const denied = await pollUntil(
      "the worker to report the denied tenant request",
      () =>
        completion(
          initialWorker.output(),
          (line) => line.hintCode === "KUBERNETES_TENANT_ACCESS_DENIED",
        ),
      { worker: initialWorker, timeoutMs: 60_000 },
    );
    assert.equal(denied.code, "NAMESPACE_INCOMPLETE");
    assert.equal(denied.result, "pending");
    assert.ok(typeof denied.workId === "string" && denied.workId.length > 0);

    // Stop after the deferral commits so the replacement must pick up the original work.
    await stopProcess(initialWorker.child, { graceMs: 15_000 });
    assert.equal(initialWorker.child.exitCode, 0, "initial Worker must exit cleanly");
    await grantTenantAccess(context, namespace.data.id);
    const worker = await startKubernetesWorker(context);
    const readyNamespace = await waitForNamespaceReady(first, namespace.data.id, worker);
    const ready = await pollUntil(
      "the worker to finish the authorized pass",
      () => completion(worker.output(), (line) => line.result === "success"),
      { worker },
    );
    assert.equal(ready.code, "NAMESPACE_RECONCILED");
    assert.equal(ready.hintCode, undefined);
    assert.equal(ready.workId, denied.workId);

    const { agent } = await createKubernetesConfiguredAgent(
      first,
      namespace.data.id,
      `agent-${randomUUID()}`,
    );
    assert.equal(Object.hasOwn(agent, "installationId"), false);
    assert.equal(typeof agent.servicePrincipalId, "string");
    assert.notEqual(agent.servicePrincipalId.trim(), "");
    assert.equal(agent.namespaceId, namespace.data.id);

    const persisted = await pool.query<{
      audit_events: number;
      queued_operations: number;
      successful_settlements: number;
      configurations: number;
      agent_service_principals: number;
    }>(
      `SELECT
       (SELECT count(*)::integer FROM occ.audit_events
         WHERE resource_id = $1 OR resource_id = $2 OR resource_id = $3) AS audit_events,
       (SELECT count(*)::integer FROM occ.controller_work
         WHERE namespace_id = $1) AS queued_operations,
       (SELECT count(*)::integer FROM occ.audit_events
         WHERE namespace_id = $1 AND resource_id = $1 AND action = 'reconcile'
           AND outcome = 'success' AND details->>'reasonCode' = 'RECONCILE_SUCCEEDED'
           AND details->>'workId' = $4) AS successful_settlements,
       (SELECT count(*)::integer FROM occ.configurations
         WHERE namespace_id = $1 AND id = $3) AS configurations,
       (SELECT count(*)::integer FROM occ.iam_identities
         WHERE namespace_id = $1 AND agent_id = $2
           AND kind = 'service_principal') AS agent_service_principals`,
      [namespace.data.id, agent.id, agent.configurationId, denied.workId],
    );
    const [persistedCounts] = persisted.rows;
    assert.ok(persistedCounts);
    assert.ok(persistedCounts.audit_events >= 3);
    assert.equal(persistedCounts.queued_operations, 1);
    assert.equal(persistedCounts.successful_settlements, 1);
    assert.equal(persistedCounts.configurations, 1);
    assert.equal(persistedCounts.agent_service_principals, 1);

    const unauthenticated = await request(first, "GET", "/namespaces", undefined, {
      authenticated: false,
    });
    assert.equal(unauthenticated.status, 401);
    const { error, requestId } = unauthenticated;
    assert.equal(error?.code, "UNAUTHENTICATED");
    assert.ok(requestId);
    assert.match(requestId, /^req_/);
    // A request rejected before admission records only its result. It has no verified actor.
    const audit = await waitFor("denied request result", async () => {
      const result = await pool.query(
        `SELECT kind, action, outcome, actor_id, resource_kind, resource_id,
              details->'__occAuditMetadata'->'actor' AS actor,
              details->>'operationId' AS operation_id, details->>'method' AS method,
              (details->>'statusCode')::integer AS status_code
       FROM occ.audit_events
       WHERE details->'__occAuditMetadata'->>'requestId' = $1`,
        [requestId],
      );
      return result.rows.length >= 1 ? result : undefined;
    });
    assert.deepEqual(audit.rows, [
      {
        kind: "api_request",
        action: "openclaw.api.request.result",
        outcome: "denied",
        actor_id: "unresolved",
        resource_kind: "installation",
        resource_id: installation.id,
        actor: { unresolved: true },
        operation_id: "listNamespaces",
        method: "GET",
        status_code: 401,
      },
    ]);

    await stopProcess(worker.child);
    await stopProcess(first.child);
    const restarted = await startKubernetesController(context);

    const reloadedInstallation = await request<Installation>(restarted, "GET", "/installation");
    assert.equal(reloadedInstallation.status, 200);
    assert.deepEqual(reloadedInstallation.data, installation);

    const reloadedNamespace = await request<Namespace>(
      restarted,
      "GET",
      `/namespaces/${namespace.data.id}`,
    );
    assert.equal(reloadedNamespace.status, 200);
    assert.deepEqual(reloadedNamespace.data, readyNamespace);

    const reloadedAgent = await request<AgentReadResponse["data"]>(
      restarted,
      "GET",
      `/namespaces/${namespace.data.id}/agents/${agent.id}`,
    );
    assert.equal(reloadedAgent.status, 200);
    assert.deepEqual(reloadedAgent.data, agent);

    const duplicateBootstrap = await request(restarted, "POST", "/installation/bootstrap", {
      name: "Forbidden second Installation",
    });
    assert.equal(duplicateBootstrap.status, 409);
    const installations = await pool.query<CountRow>(
      "SELECT count(*)::integer AS count FROM occ.installation",
    );
    const [installationCount] = installations.rows;
    assert.ok(installationCount);
    assert.equal(installationCount.count, 1);
  },
);

stateCase(
  "real OCC creates concurrent Namespace Agents and durably associates revisions with their owner",
  requiresPostgresAndKubernetesConfiguration,
  async (context) => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: await prepareCaseDatabase(context, ownDatabase) });
    context.after(() => pool.end());
    const process = await startKubernetesController(context);

    const namespace = await request<Namespace>(process, "POST", "/namespaces", {
      name: `concurrent-agents-${randomUUID()}`,
    });
    assert.equal(namespace.status, 201);
    assert.equal(namespace.data.status, "provisioning");
    cleanupKubernetesNamespaces(context, [namespace.data.id]);

    const worker = await startKubernetesWorker(context);
    await grantTenantAccess(context, namespace.data.id);
    await waitForNamespaceReady(process, namespace.data.id, worker);

    const firstValues = { ...defaultAgentConfigurationValues, model: { id: "gpt-integration" } };
    const secondValues = {
      ...defaultAgentConfigurationValues,
      model: { id: "gpt-integration-sibling" },
    };
    const [firstConfiguration, secondConfiguration] = await Promise.all([
      createConfiguration(process, namespace.data.id, firstValues),
      createConfiguration(process, namespace.data.id, secondValues),
    ]);
    const [first, second] = await Promise.all([
      request<KubernetesFixtureAgent>(process, "POST", `/namespaces/${namespace.data.id}/agents`, {
        name: `first-${randomUUID()}`,
        configurationId: firstConfiguration.id,
        ...(await createKubernetesModelBinding(process, namespace.data.id)),
        gatewayManagedMode: false,
      }),
      request<KubernetesFixtureAgent>(process, "POST", `/namespaces/${namespace.data.id}/agents`, {
        name: `second-${randomUUID()}`,
        configurationId: secondConfiguration.id,
        ...(await createKubernetesModelBinding(process, namespace.data.id)),
        gatewayManagedMode: false,
      }),
    ]);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(first.data.id, second.data.id);
    assert.equal(first.data.namespaceId, namespace.data.id);
    assert.equal(second.data.namespaceId, namespace.data.id);
    assert.equal(typeof first.data.servicePrincipalId, "string");
    assert.notEqual(first.data.servicePrincipalId.trim(), "");
    assert.equal(typeof second.data.servicePrincipalId, "string");
    assert.notEqual(second.data.servicePrincipalId.trim(), "");
    const stillReady = await request<Namespace>(process, "GET", `/namespaces/${namespace.data.id}`);
    assert.equal(stillReady.status, 200);
    assert.equal(stillReady.data.status, "ready");
    const listed = await request<AgentListResponse["data"]>(
      process,
      "GET",
      `/namespaces/${namespace.data.id}/agents`,
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.data.map(({ id }) => id).sort(),
      [first.data.id, second.data.id].sort(),
    );

    const persistedAgents = await pool.query<{
      id: string;
      namespace_id: string;
      execution_mode: AgentResponse["data"]["executionMode"];
      service_principal_id: string;
      kind: string;
      agent_id: string;
    }>(
      `SELECT agent.id, agent.namespace_id, agent.execution_mode, agent.service_principal_id,
              identity.kind, identity.agent_id
       FROM occ.agents AS agent
       JOIN occ.iam_identities AS identity
         ON identity.id = agent.service_principal_id
        AND identity.namespace_id = agent.namespace_id
        AND identity.agent_id = agent.id
       WHERE agent.namespace_id = $1 ORDER BY agent.id`,
      [namespace.data.id],
    );
    assert.equal(persistedAgents.rowCount, 2);
    const [firstPersistedAgent, secondPersistedAgent] = persistedAgents.rows;
    assert.ok(firstPersistedAgent);
    assert.ok(secondPersistedAgent);
    assert.deepEqual(
      persistedAgents.rows.map(({ id }) => id),
      [first.data.id, second.data.id].sort(),
    );
    assert.notEqual(
      firstPersistedAgent.service_principal_id,
      secondPersistedAgent.service_principal_id,
    );
    assert.ok(persistedAgents.rows.every(({ execution_mode }) => execution_mode === "embedded"));
    assert.ok(persistedAgents.rows.every(({ kind }) => kind === "service_principal"));

    const historyBefore = await request<AgentRevisionListResponse["data"]>(
      process,
      "GET",
      `/namespaces/${namespace.data.id}/agents/${first.data.id}/revisions`,
    );
    assert.equal(historyBefore.status, 200);
    assert.deepEqual(historyBefore.data, []);

    const deployment = await request<Revision>(
      process,
      "POST",
      `/namespaces/${namespace.data.id}/agents/${first.data.id}/deploy`,
      { development: true },
    );
    assert.equal(deployment.status, 202);
    const revision = deployment.data;
    assert.equal(revision.namespaceId, namespace.data.id);
    assert.equal(revision.agentId, first.data.id);
    assert.equal(revision.revision, 1);
    assert.equal(revision.configurationId, firstConfiguration.id);
    assert.equal(revision.configurationKind, "agent");
    assert.equal(revision.configurationGeneration, 1);
    assert.deepEqual(revision.harnessAuth, first.data.harnessAuth);
    assert.deepEqual(revision.credentialSources, [{ sourceId: first.data.harnessAuth.sourceId }]);
    assert.deepEqual(revision.configuration, admitted(servedAs(firstValues, first.data.name)));
    assert.deepEqual(revision.harness, {
      id: "openclaw",
      version: "1.0.0",
      mode: "embedded",
      overrides: {},
      configuration: {
        modelProvider: {
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          supportsStandaloneWebSearch: false,
        },
      },
    });
    assert.deepEqual(revision.compute, {
      id: "compute-kubernetes",
      implementation: "occ/kubernetes",
    });

    const activeAgent = await pollUntil(
      `independent worker to activate admitted revision ${revision.id}`,
      async () => {
        const current = await request<AgentReadResponse["data"]>(
          process,
          "GET",
          `/namespaces/${namespace.data.id}/agents/${first.data.id}`,
        );
        assert.equal(current.status, 200);
        return current.data.activeRevisionId === revision.id ? current.data : undefined;
      },
      { worker, timeoutMs: 60_000 },
    );

    const [firstHistory, secondHistory] = await Promise.all([
      request<AgentRevisionListResponse["data"]>(
        process,
        "GET",
        `/namespaces/${namespace.data.id}/agents/${first.data.id}/revisions`,
      ),
      request<AgentRevisionListResponse["data"]>(
        process,
        "GET",
        `/namespaces/${namespace.data.id}/agents/${second.data.id}/revisions`,
      ),
    ]);
    assert.equal(firstHistory.status, 200);
    assert.equal(secondHistory.status, 200);
    const [firstStatus] = activatedStatuses(firstHistory.data);
    assert.ok(firstStatus);
    assert.deepEqual(firstHistory.data, [revisionSummary(revision, firstStatus)]);
    assert.deepEqual(secondHistory.data, []);

    const actor = await pool.query<{ id: string }>(
      `SELECT identity.id
       FROM occ.iam_identities AS identity
       JOIN occ."user" AS auth_user ON auth_user.id = identity.subject
       WHERE auth_user.email = $1`,
      [adminEmail],
    );
    assert.equal(actor.rowCount, 1);
    const [identity] = actor.rows;
    assert.ok(identity);
    const principalId = identity.id;

    const persistedRevision = await pool.query<{
      agent_id: string;
      namespace_id: string;
      active_revision_id: string | null;
      revision_id: string;
      revision_number: string;
      admitted_spec: PersistedRevisionSpec;
    }>(
      `SELECT agent.id AS agent_id, agent.namespace_id, agent.active_revision_id,
              revision.id AS revision_id, revision.revision_number, revision.admitted_spec
       FROM occ.agents AS agent
       JOIN occ.agent_revisions AS revision
         ON revision.namespace_id = agent.namespace_id AND revision.agent_id = agent.id
       WHERE agent.namespace_id = $1 AND agent.id = $2`,
      [namespace.data.id, first.data.id],
    );
    assert.equal(persistedRevision.rowCount, 1);
    const [revisionRow] = persistedRevision.rows;
    assert.ok(revisionRow);
    assert.equal(revisionRow.agent_id, first.data.id);
    assert.equal(revisionRow.namespace_id, namespace.data.id);
    assert.equal(revisionRow.revision_id, revision.id);
    assert.equal(Number(revisionRow.revision_number), 1);
    assert.deepEqual(revisionRow.admitted_spec, {
      configuration_id: revision.configurationId,
      configuration_kind: revision.configurationKind,
      configuration_generation: revision.configurationGeneration,
      draft_spec: admitted(servedAs(firstValues, first.data.name)),
      ...(await persistedModel(pool, first.data.harnessAuth.sourceId)),
      harness: revision.harness,
      compute: persistedCompute(revisionRow.admitted_spec, revision.compute),
    });
    assert.equal(revisionRow.active_revision_id, revision.id);
    assert.equal(activeAgent.activeRevisionId, revision.id);

    // Activation is visible before post-commit effects complete the worker claim.
    // Wait for durable completion before asserting the admitted work's ownership.
    const revisionWork = await pollUntil(
      `admitted revision ${revision.id} work to succeed`,
      async () => {
        const current = await pool.query<{
          namespace_id: string;
          agent_id: string | null;
          revision_id: string | null;
          actor_id: string;
          state: ControllerWork["state"];
        }>(
          `SELECT namespace_id, agent_id, revision_id, actor_id, state
           FROM occ.controller_work WHERE revision_id = $1`,
          [revision.id],
        );
        assert.equal(current.rowCount, 1);
        const [workRow] = current.rows;
        assert.ok(workRow);
        assert.notEqual(
          workRow.state,
          "failed_permanent",
          `Revision ${revision.id} work failed permanently`,
        );
        return workRow.state === "succeeded" ? current : undefined;
      },
      { worker },
    );
    assert.deepEqual(revisionWork.rows, [
      {
        namespace_id: namespace.data.id,
        agent_id: first.data.id,
        revision_id: revision.id,
        actor_id: principalId,
        state: "succeeded",
      },
    ]);
  },
);

stateCase(
  "independent PostgreSQL API and worker provision isolated Namespaces, activate admitted revisions, and tombstone deletion",
  requiresPostgresAndKubernetesConfiguration,
  async (context) => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: await prepareCaseDatabase(context, ownDatabase) });
    context.after(() => pool.end());
    const api = await startKubernetesController(context);

    const installation = await request(api, "GET", "/installation");
    if (installation.status === 404) {
      const created = await request(api, "POST", "/installation/bootstrap", {
        name: "Independent PostgreSQL worker integration",
      });
      assert.equal(created.status, 201);
    } else {
      assert.equal(installation.status, 200);
    }

    const [removed, retained] = await Promise.all([
      request<Namespace>(api, "POST", "/namespaces", { name: `worker-remove-${randomUUID()}` }),
      request<Namespace>(api, "POST", "/namespaces", { name: `worker-retain-${randomUUID()}` }),
    ]);
    for (const namespace of [removed, retained]) {
      assert.equal(namespace.status, 201);
      assert.equal(namespace.data.status, "provisioning");
      assert.equal(Object.hasOwn(namespace.data, "installationId"), false);
    }
    assert.notEqual(removed.data.id, retained.data.id);
    cleanupKubernetesNamespaces(context, [removed.data.id, retained.data.id]);

    const worker = await startKubernetesWorker(context);
    await Promise.all([
      grantTenantAccess(context, removed.data.id),
      grantTenantAccess(context, retained.data.id),
    ]);
    for (const namespace of [removed, retained]) {
      await waitForNamespaceReady(api, namespace.data.id, worker);
    }

    const { agent } = await createKubernetesConfiguredAgent(
      api,
      retained.data.id,
      `worker-agent-${randomUUID()}`,
    );
    const preDeploymentWork = await pool.query<{ idempotency_key: string }>(
      `SELECT idempotency_key FROM occ.controller_work
       WHERE namespace_id = $1 AND agent_id = $2`,
      [retained.data.id, agent.id],
    );
    assert.equal(preDeploymentWork.rowCount, 0, "Agent creation must not enqueue deployment work");

    const deployment = await request<Revision>(
      api,
      "POST",
      `/namespaces/${retained.data.id}/agents/${agent.id}/deploy`,
      { development: true },
    );
    assert.equal(deployment.status, 202);
    const revision = deployment.data;
    assert.deepEqual(revision.harness, {
      id: "openclaw",
      version: "1.0.0",
      mode: "embedded",
      overrides: {},
      configuration: {
        modelProvider: {
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          supportsStandaloneWebSearch: false,
        },
      },
    });
    assert.deepEqual(revision.compute, {
      id: "compute-kubernetes",
      implementation: "occ/kubernetes",
    });

    await pollUntil(
      `independent worker to activate admitted revision ${revision.id}`,
      async () => {
        const current = await request<AgentReadResponse["data"]>(
          api,
          "GET",
          `/namespaces/${retained.data.id}/agents/${agent.id}`,
        );
        assert.equal(current.status, 200);
        return current.data.activeRevisionId === revision.id ? current.data : undefined;
      },
      { worker, timeoutMs: 60_000 },
    );

    const deletion = await request<Namespace>(api, "DELETE", `/namespaces/${removed.data.id}`);
    assert.equal(deletion.status, 202);
    assert.equal(deletion.data.status, "deleting");

    const tombstone = await pollUntil(
      `Namespace ${removed.data.id} to receive its exact durable deletion tombstone`,
      async () => {
        const rows = await pool.query<{
          id: string;
          status: Namespace["status"];
          deleted_at: Date | null;
        }>("SELECT id, status, deleted_at FROM occ.namespaces WHERE id = $1", [removed.data.id]);
        assert.equal(rows.rowCount, 1);
        const [row] = rows.rows;
        assert.ok(row);
        return row.deleted_at === null ? undefined : row;
      },
      { worker, timeoutMs: 60_000 },
    );
    assert.equal(tombstone.id, removed.data.id);
    assert.equal(tombstone.status, "deleting");
    assert.ok(tombstone.deleted_at instanceof Date);
    assert.equal((await request(api, "GET", `/namespaces/${removed.data.id}`)).status, 404);

    const unaffected = await request<Namespace>(api, "GET", `/namespaces/${retained.data.id}`);
    assert.equal(unaffected.status, 200);
    assert.equal(unaffected.data.id, retained.data.id);
    assert.equal(unaffected.data.status, "ready");

    const work = await pool.query<NamespaceWorkRow>(
      `SELECT namespace_id, namespace_target, state
       FROM occ.controller_work
       WHERE namespace_id = ANY($1::text[]) AND agent_id IS NULL
       ORDER BY namespace_id, namespace_target`,
      [[removed.data.id, retained.data.id]],
    );
    assert.deepEqual(
      work.rows.map(({ namespace_id, namespace_target, state }) => ({
        namespaceId: namespace_id,
        target: namespace_target,
        state,
      })),
      [
        { namespaceId: removed.data.id, target: "deleted", state: "succeeded" },
        { namespaceId: removed.data.id, target: "ready", state: "succeeded" },
        { namespaceId: retained.data.id, target: "ready", state: "succeeded" },
      ].sort((left, right) => {
        const owners = left.namespaceId.localeCompare(right.namespaceId);
        return owners === 0 ? left.target.localeCompare(right.target) : owners;
      }),
    );

    const admittedWork = await pool.query<{
      idempotency_key: string;
      state: ControllerWork["state"];
      attempt_count: number;
      claim_token: string | null;
      lease_expires_at: Date | null;
      completed_at: Date | null;
    }>(
      `SELECT idempotency_key, state, attempt_count, claim_token,
              lease_expires_at, completed_at
       FROM occ.controller_work WHERE revision_id = $1`,
      [revision.id],
    );
    assert.equal(admittedWork.rowCount, 1);
    const [admittedWorkRow] = admittedWork.rows;
    assert.ok(admittedWorkRow);
    assert.equal(admittedWorkRow.idempotency_key, `agent_revision:${revision.id}:reconcile`);
    assert.equal(admittedWorkRow.state, "succeeded");
    assert.equal(admittedWorkRow.attempt_count, 1);
    assert.equal(admittedWorkRow.claim_token, null);
    assert.equal(admittedWorkRow.lease_expires_at, null);
    assert.ok(admittedWorkRow.completed_at instanceof Date);
  },
);

stateCase(
  "PostgreSQL API and worker preserve immutable deployments, stable identities, and tenant isolation",
  requiresPostgresAndKubernetesConfiguration,
  async (context) => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: await prepareCaseDatabase(context, ownDatabase) });
    context.after(() => pool.end());
    let api = await startKubernetesController(context);

    const existingInstallation = await request(api, "GET", "/installation");
    if (existingInstallation.status === 404) {
      const bootstrapped = await request(api, "POST", "/installation/bootstrap", {
        name: "Immutable revision integration",
      });
      assert.equal(bootstrapped.status, 201);
    } else {
      assert.equal(existingInstallation.status, 200);
    }

    const [firstNamespace, secondNamespace] = await Promise.all([
      request<Namespace>(api, "POST", "/namespaces", { name: `revision-tenant-a-${randomUUID()}` }),
      request<Namespace>(api, "POST", "/namespaces", { name: `revision-tenant-b-${randomUUID()}` }),
    ]);
    assert.equal(firstNamespace.status, 201);
    assert.equal(secondNamespace.status, 201);
    const namespaceA = firstNamespace.data.id;
    const namespaceB = secondNamespace.data.id;
    cleanupKubernetesNamespaces(context, [namespaceA, namespaceB]);

    const worker = await startKubernetesWorker(context);
    await Promise.all([
      grantTenantAccess(context, namespaceA),
      grantTenantAccess(context, namespaceB),
    ]);
    for (const namespaceId of [namespaceA, namespaceB]) {
      await waitForNamespaceReady(api, namespaceId, worker);
    }

    const originalConfigValues = {
      ...defaultAgentConfigurationValues,
      model: { id: "draft-original" },
      tools: ["lookup"],
    };
    const [
      { configuration: primaryConfiguration, agent: primary },
      { agent: sibling },
      { agent: foreign },
      { agent: restricted },
    ] = await Promise.all([
      createKubernetesConfiguredAgent(
        api,
        namespaceA,
        `revision-primary-${randomUUID()}`,
        originalConfigValues,
      ),
      createKubernetesConfiguredAgent(api, namespaceA, `revision-sibling-${randomUUID()}`, {
        ...defaultAgentConfigurationValues,
        model: { id: "tenant-a-sibling" },
      }),
      createKubernetesConfiguredAgent(api, namespaceB, `revision-foreign-${randomUUID()}`, {
        ...defaultAgentConfigurationValues,
        model: { id: "tenant-b" },
      }),
      createKubernetesConfiguredAgent(api, namespaceA, `revision-restricted-${randomUUID()}`),
    ]);
    for (const created of [primary, sibling, foreign, restricted]) {
      assert.equal(typeof created.servicePrincipalId, "string");
      assert.notEqual(created.servicePrincipalId.trim(), "");
    }
    assert.equal(primary.configurationId, primaryConfiguration.id);

    const persistedConfigValues = {
      ...defaultAgentConfigurationValues,
      model: { id: "draft-persisted" },
      tools: ["lookup", "search"],
    };
    const persistedConfiguration = await updateConfiguration(
      api,
      namespaceA,
      primaryConfiguration.id,
      persistedConfigValues,
    );
    assert.equal(persistedConfiguration.id, primaryConfiguration.id);
    assert.equal(persistedConfiguration.generation, 2);
    assert.deepEqual(persistedConfiguration.values, persistedConfigValues);

    const noMetadataEffects = await pool.query<CountRow>(
      `SELECT count(*)::integer AS count FROM occ.controller_work
       WHERE namespace_id = ANY($1::text[]) AND agent_id IS NOT NULL`,
      [[namespaceA, namespaceB]],
    );
    const [metadataEffects] = noMetadataEffects.rows;
    assert.ok(metadataEffects);
    assert.equal(metadataEffects.count, 0);

    const deniedTargetConfiguration = await createConfiguration(api, namespaceA, {
      ...defaultAgentConfigurationValues,
      model: { id: "unauthorized-update" },
    });
    await pool.query<never>(
      `INSERT INTO occ.iam_restrictions
       (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $3, 'update', 'agent', $4, 'deny'),
              ($2, $3, 'deploy', 'agent', $4, 'deny')`,
      [
        `restriction-update-${randomUUID()}`,
        `restriction-deploy-${randomUUID()}`,
        namespaceA,
        restricted.id,
      ],
    );

    await stopProcess(api.child);
    api = await startKubernetesController(context);
    const afterRestart = await request<Configuration>(
      api,
      "GET",
      `/namespaces/${namespaceA}/configurations/${primaryConfiguration.id}`,
    );
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.data.generation, 2);
    assert.deepEqual(afterRestart.data.values, persistedConfigValues);

    const deniedUpdate = await request(
      api,
      "PATCH",
      `/namespaces/${namespaceA}/agents/${restricted.id}`,
      { configurationId: deniedTargetConfiguration.id },
    );
    assert.equal(deniedUpdate.status, 403);
    const deniedDeployment = await request(
      api,
      "POST",
      `/namespaces/${namespaceA}/agents/${restricted.id}/deploy`,
      { development: true },
    );
    assert.equal(deniedDeployment.status, 403);
    const deniedMutation = await pool.query<{
      configuration_id: string;
      revisions: number;
      work: number;
    }>(
      `SELECT agent.configuration_id,
              (SELECT count(*)::integer FROM occ.agent_revisions WHERE agent_id = agent.id)
                AS revisions,
              (SELECT count(*)::integer FROM occ.controller_work WHERE agent_id = agent.id)
                AS work
       FROM occ.agents AS agent WHERE agent.id = $1`,
      [restricted.id],
    );
    assert.deepEqual(deniedMutation.rows, [
      { configuration_id: restricted.configurationId, revisions: 0, work: 0 },
    ]);

    const firstDeployment = await request<Revision>(
      api,
      "POST",
      `/namespaces/${namespaceA}/agents/${primary.id}/deploy`,
      { development: true },
    );
    assert.equal(firstDeployment.status, 202);
    const firstRevision = firstDeployment.data;
    assert.deepEqual(Object.keys(firstRevision).sort(), [
      "agentId",
      "backendId",
      "compute",
      "configuration",
      "configurationGeneration",
      "configurationId",
      "configurationKind",
      "createdAt",
      "credentialSources",
      "development",
      "gatewayManagedMode",
      "harness",
      "harnessAuth",
      "id",
      "namespaceId",
      "platformDrivers",
      "revision",
    ]);
    assert.equal(firstRevision.development, true);
    assert.equal(firstRevision.namespaceId, namespaceA);
    assert.equal(firstRevision.agentId, primary.id);
    assert.equal(firstRevision.revision, 1);
    assert.equal(firstRevision.configurationId, primaryConfiguration.id);
    assert.equal(firstRevision.configurationKind, "agent");
    assert.equal(firstRevision.configurationGeneration, 2);
    assert.deepEqual(firstRevision.harnessAuth, primary.harnessAuth);
    assert.deepEqual(firstRevision.credentialSources, [{ sourceId: primary.harnessAuth.sourceId }]);
    assert.deepEqual(
      firstRevision.configuration,
      admitted(servedAs(persistedConfigValues, primary.name)),
    );
    assert.deepEqual(firstRevision.harness, {
      id: "openclaw",
      version: "1.0.0",
      mode: "embedded",
      overrides: {},
      configuration: {
        modelProvider: {
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          supportsStandaloneWebSearch: false,
        },
      },
    });
    assert.deepEqual(firstRevision.compute, {
      id: "compute-kubernetes",
      implementation: "occ/kubernetes",
    });
    assert.equal(Object.hasOwn(firstRevision, "servicePrincipalId"), false);

    const agentPath = `/namespaces/${namespaceA}/agents/${primary.id}`;
    await pollUntil(
      `first deployment ${firstRevision.id} to succeed`,
      async () => {
        const current = await request<AgentDeploymentStatusResponse["data"]>(
          api,
          "GET",
          `${agentPath}/deployments/${firstRevision.id}`,
        );
        assert.equal(current.status, 200);
        assert.notEqual(current.data.status, "failed");
        return current.data.status === "succeeded" ? current.data : undefined;
      },
      { worker, timeoutMs: 60_000 },
    );
    const active = await request<AgentReadResponse["data"]>(api, "GET", agentPath);
    assert.equal(active.status, 200);
    assert.equal(active.data.activeRevisionId, firstRevision.id);

    // The administrator can already read the Agent. A separate analyst needs an exact grant.
    const auditPath = `${agentPath}/audit-events?limit=100`;
    assert.equal((await request(api, "GET", auditPath)).status, 200);
    const credentials = {
      email: `audit-analyst-${randomUUID()}@example.com`,
      password: randomUUID(),
    };
    const account = await request<{ principalId: string }>(api, "POST", "/api/auth/accounts", {
      ...credentials,
      name: "Audit analyst",
    });
    assert.equal(account.status, 201);
    const session = await signInWithEmailPassword({
      ...credentials,
      origin: api.session.origin,
      fetch: createConsoleFixtureTransport(api.session.origin, api.origin).fetchThroughLoopback,
    });
    const analyst = { origin: api.origin, session };
    const deniedAudit = await request(analyst, "GET", auditPath);
    assert.equal(deniedAudit.status, 403);
    assert.equal(deniedAudit.data, undefined);
    const role = await request<IAMRoleResponse["data"]>(
      api,
      "POST",
      `/namespaces/${namespaceA}/iam/roles`,
      {
        name: "Agent audit reader",
        permissions: [{ action: "read_audit", resourceKind: "agent" }],
      },
    );
    assert.equal(role.status, 201);
    const grant = await request(api, "POST", `/namespaces/${namespaceA}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: account.data.principalId,
      roleId: role.data.id,
      resourceKind: "agent",
      resourceId: primary.id,
    });
    assert.equal(grant.status, 201);
    assert.equal((await request(analyst, "GET", agentPath)).status, 403);
    const audit = await request<AgentAuditPage>(analyst, "GET", auditPath);
    assert.equal(audit.status, 200);

    // Follow the original HTTP request to the work item and the worker attempt that succeeded.
    const { requestId } = firstDeployment;
    assert.ok(requestId);
    assert.match(requestId, /^req_[0-9a-f-]{36}$/);
    const queued = audit.data.events.find(
      (entry) => entry.event === "work_queued" && entry.requestId === requestId,
    );
    assert.ok(
      queued?.event === "work_queued",
      "the audit page must include the queue record for the deploy request",
    );
    assert.ok(queued.workId);
    assert.match(queued.workId, /^work_[0-9a-f]{64}$/);
    const result = audit.data.events.find(
      (entry) =>
        entry.event === "work_result" &&
        entry.workId === queued.workId &&
        entry.workState === "succeeded",
    );
    assert.ok(result?.event === "work_result");
    assert.equal(result.outcome, "success");
    assert.ok(result.attemptId);
    assert.match(result.attemptId, /^aud_[0-9a-f-]{36}$/);
    const claim = audit.data.events.find(
      (entry) =>
        entry.event === "work_claimed" &&
        entry.workId === queued.workId &&
        entry.attemptId === result.attemptId,
    );
    assert.ok(claim?.event === "work_claimed");
    assert.equal(claim.id, result.attemptId);
    context.diagnostic(
      `Agent audit HTTP ${deniedAudit.status} before grant, ${audit.status} after grant. ${requestId} -> ${queued.workId} -> ${claim.id} -> ${result.id} succeeded`,
    );

    const replacementConfigValues = {
      ...defaultAgentConfigurationValues,
      model: { id: "draft-replacement" },
      tools: ["replace"],
    };
    const replacement = await updateConfiguration(
      api,
      namespaceA,
      primaryConfiguration.id,
      replacementConfigValues,
    );
    assert.equal(replacement.generation, 3);

    const [secondDeployment, siblingDeployment, foreignDeployment] = await Promise.all([
      request<Revision>(api, "POST", `/namespaces/${namespaceA}/agents/${primary.id}/deploy`, {
        development: true,
      }),
      request<Revision>(api, "POST", `/namespaces/${namespaceA}/agents/${sibling.id}/deploy`, {
        development: true,
      }),
      request<Revision>(api, "POST", `/namespaces/${namespaceB}/agents/${foreign.id}/deploy`, {
        development: true,
      }),
    ]);
    for (const deployment of [secondDeployment, siblingDeployment, foreignDeployment]) {
      assert.equal(deployment.status, 202);
    }
    const secondRevision = secondDeployment.data;
    assert.equal(secondRevision.revision, 2);
    assert.notEqual(secondRevision.id, firstRevision.id);
    assert.equal(secondRevision.configurationId, primaryConfiguration.id);
    assert.equal(secondRevision.configurationGeneration, 3);
    assert.deepEqual(secondRevision.harnessAuth, firstRevision.harnessAuth);
    assert.deepEqual(
      secondRevision.configuration,
      admitted(servedAs(replacementConfigValues, primary.name)),
    );

    const deployments = [
      [namespaceA, primary, secondRevision],
      [namespaceA, sibling, siblingDeployment.data],
      [namespaceB, foreign, foreignDeployment.data],
    ] as const;
    for (const [namespaceId, agent, revision] of deployments) {
      await pollUntil(
        `Agent ${agent.id} to activate revision ${revision.id}`,
        async () => {
          const current = await request<AgentReadResponse["data"]>(
            api,
            "GET",
            `/namespaces/${namespaceId}/agents/${agent.id}`,
          );
          assert.equal(current.status, 200);
          return current.data.activeRevisionId === revision.id ? current.data : undefined;
        },
        { worker, timeoutMs: 60_000 },
      );
    }

    const history = await request<AgentRevisionListResponse["data"]>(
      api,
      "GET",
      `/namespaces/${namespaceA}/agents/${primary.id}/revisions`,
    );
    assert.equal(history.status, 200);
    const [secondStatus, earlierStatus] = activatedStatuses(history.data);
    assert.ok(secondStatus);
    assert.ok(earlierStatus);
    assert.deepEqual(history.data, [
      revisionSummary(secondRevision, secondStatus),
      revisionSummary(firstRevision, earlierStatus),
    ]);
    const firstRevisionRead = await request<AgentRevisionReadResponse["data"]>(
      api,
      "GET",
      `/namespaces/${namespaceA}/agents/${primary.id}/revisions/${firstRevision.id}`,
    );
    assert.equal(firstRevisionRead.status, 200);
    assert.deepEqual(firstRevisionRead.data, firstRevision);
    const foreignRead = await request(
      api,
      "GET",
      `/namespaces/${namespaceB}/agents/${foreign.id}/revisions/${firstRevision.id}`,
    );
    assert.equal(foreignRead.status, 404);

    const persistedRevisions = await pool.query<{
      id: string;
      namespace_id: string;
      agent_id: string;
      revision_number: string;
      admitted_spec: PersistedRevisionSpec;
      service_principal_id: string;
    }>(
      `SELECT revision.id, revision.namespace_id, revision.agent_id,
              revision.revision_number, revision.admitted_spec,
              agent.service_principal_id
       FROM occ.agent_revisions AS revision
       JOIN occ.agents AS agent
         ON agent.namespace_id = revision.namespace_id AND agent.id = revision.agent_id
       WHERE revision.agent_id = $1 ORDER BY revision.revision_number`,
      [primary.id],
    );
    assert.equal(persistedRevisions.rowCount, 2);
    const [firstPersistedRevision, secondPersistedRevision] = persistedRevisions.rows;
    assert.ok(firstPersistedRevision);
    assert.ok(secondPersistedRevision);
    const model = await persistedModel(pool, primary.harnessAuth.sourceId);
    assert.deepEqual(firstPersistedRevision.admitted_spec, {
      configuration_id: firstRevision.configurationId,
      configuration_kind: firstRevision.configurationKind,
      configuration_generation: firstRevision.configurationGeneration,
      draft_spec: admitted(servedAs(persistedConfigValues, primary.name)),
      ...model,
      harness: firstRevision.harness,
      compute: persistedCompute(firstPersistedRevision.admitted_spec, firstRevision.compute),
    });
    assert.deepEqual(secondPersistedRevision.admitted_spec, {
      configuration_id: secondRevision.configurationId,
      configuration_kind: secondRevision.configurationKind,
      configuration_generation: secondRevision.configurationGeneration,
      draft_spec: admitted(servedAs(replacementConfigValues, primary.name)),
      ...model,
      harness: secondRevision.harness,
      compute: persistedCompute(secondPersistedRevision.admitted_spec, secondRevision.compute),
    });
    assert.equal(
      firstPersistedRevision.admitted_spec.compute.admission,
      secondPersistedRevision.admitted_spec.compute.admission,
      "unchanged saved provider settings retain their admission across draft revisions",
    );
    assert.equal(
      firstPersistedRevision.service_principal_id,
      secondPersistedRevision.service_principal_id,
    );

    const identities = await pool.query<{
      namespace_id: string | null;
      agent_id: string | null;
      id: string;
    }>(
      `SELECT namespace_id, agent_id, id FROM occ.iam_identities
       WHERE kind = 'service_principal' AND agent_id = ANY($1::text[])
       ORDER BY agent_id`,
      [[primary.id, sibling.id, foreign.id]],
    );
    assert.equal(identities.rowCount, 3);
    assert.equal(new Set(identities.rows.map(({ id }) => id)).size, 3);
    const primaryIdentity = identities.rows.find(({ agent_id }) => agent_id === primary.id);
    assert.ok(primaryIdentity);
    assert.equal(primaryIdentity.namespace_id, namespaceA);
    assert.equal(primaryIdentity.id, firstPersistedRevision.service_principal_id);

    // Activation becomes visible before post-commit effects finish and the worker
    // completes its claim, so wait for the durable work state asserted below.
    const expectedRevisionIds = [
      firstRevision.id,
      secondRevision.id,
      siblingDeployment.data.id,
      foreignDeployment.data.id,
    ].sort();
    const work = await pollUntil(
      "the four admitted revision work items to succeed",
      async () => {
        const current = await pool.query<{
          namespace_id: string;
          agent_id: string | null;
          revision_id: string | null;
          idempotency_key: string;
          state: ControllerWork["state"];
        }>(
          `SELECT namespace_id, agent_id, revision_id, idempotency_key, state
           FROM occ.controller_work WHERE agent_id = ANY($1::text[])
           ORDER BY agent_id, idempotency_key`,
          [[primary.id, sibling.id, foreign.id]],
        );
        assert.equal(current.rowCount, 4);
        assert.deepEqual(
          current.rows.map(({ revision_id }) => revision_id).sort(),
          expectedRevisionIds,
        );
        for (const item of current.rows) {
          assert.notEqual(
            item.state,
            "failed_permanent",
            `Revision ${item.revision_id} work failed permanently`,
          );
        }
        return current.rows.every(({ state }) => state === "succeeded") ? current : undefined;
      },
      { worker, timeoutMs: 60_000 },
    );
    assert.equal(work.rowCount, 4);
    for (const item of work.rows) {
      assert.equal(item.state, "succeeded");
      assert.equal(item.idempotency_key, `agent_revision:${item.revision_id}:reconcile`);
    }

    const namespaceWork = await pool.query<NamespaceWorkRow>(
      `SELECT namespace_id, namespace_target, state FROM occ.controller_work
       WHERE namespace_id = ANY($1::text[]) AND agent_id IS NULL`,
      [[namespaceA, namespaceB]],
    );
    assert.equal(namespaceWork.rowCount, 2);
    assert.ok(
      namespaceWork.rows.every(
        ({ namespace_target, state }) => namespace_target === "ready" && state === "succeeded",
      ),
    );

    const lifecycle = await waitFor("revision lifecycle records", async () => {
      const result = await pool.query<{
        resource_id: string;
        action: string;
        outcome: AuditEvent["outcome"];
        details: Record<string, unknown> | null;
      }>(
        `SELECT resource_id, action, outcome, details
       FROM occ.audit_events
       WHERE resource_id = ANY($1::text[])
         AND action IN ('openclaw.agents.deploy', 'openclaw.agents.lifecycle.activate')
       ORDER BY occurred_at`,
        [[firstRevision.id, secondRevision.id]],
      );
      return result.rows.length >= 4 ? result : undefined;
    });
    assert.equal(lifecycle.rowCount, 4);
    assert.ok(lifecycle.rows.every(({ outcome }) => outcome === "success"));
    const secondActivation = lifecycle.rows.find(
      ({ resource_id, action }) =>
        resource_id === secondRevision.id && action === "openclaw.agents.lifecycle.activate",
    );
    assert.ok(secondActivation?.details);
    assert.equal(secondActivation.details.previousRevisionId, firstRevision.id);
  },
);

describe(
  "PostgreSQL platform state on live Kubernetes",
  { concurrency: caseDatabasesAvailable ? 2 : 1 },
  () => {
    for (const definition of cases) {
      test(...definition);
    }
  },
);
