import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import pg from "pg";
import { AgentAuditResponse } from "../../packages/contracts/src/api/agent-audit.ts";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  AgentResponse,
  ConfigurationResponse,
  NamespaceResponse,
  ServiceAccountResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type { AgentProvisioningRecord, ControllerWorkState } from "../../packages/occ/src/index.ts";
import {
  type Fixture,
  handedOff,
  type ProvisioningPhase,
  required,
} from "./postgres-agent-provisioning-setup.ts";

import { assertApiError } from "../helpers/api-error.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { AGENT_NAME_CONFLICT } from "../helpers/refusal-text.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

import {
  createFixture,
  grantProvisioningAuditRead,
  createProvisioningConfigurationDriver,
  createModelSource,
  identifier,
  provisioningBody,
  provisioningError,
  requestAcceptedProvisioning,
} from "./postgres-agent-provisioning-setup.ts";

// Provision Agents through the worker and return their settled provisioning views.
async function provisionAgents(fixture: Fixture, namespaceId: string, count = 1) {
  const sourceId = await createModelSource(fixture, namespaceId);
  const admitted: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const response = await fixture.requestChecked(
      AgentProvisioningResponse,
      "POST",
      `/namespaces/${namespaceId}/agents/provision`,
      {
        body: provisioningBody(sourceId),
      },
    );
    assert.equal(response.status, 202, JSON.stringify(response.body));
    admitted.push(response.data.provisioning.url);
  }
  await fixture.startWorker();
  const created: ReturnType<typeof handedOff>[] = [];
  try {
    for (const url of admitted) {
      created.push(
        await waitFor("Agent provisioning to succeed", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.status === "succeeded" ? handedOff(observed.data) : undefined;
        }),
      );
    }
  } finally {
    await fixture.stopWorker();
  }
  for (const provisioned of created) {
    fixture.cancelProvisioningAtTeardown(namespaceId, provisioned.agentId);
  }
  return created;
}

function recordingConfigurationDriver() {
  const configurationDriver = createProvisioningConfigurationDriver({
    id: "configuration-provisioning",
  });
  const deleted: string[] = [];
  const deleteStored = configurationDriver.delete.bind(configurationDriver);
  configurationDriver.delete = async (reference) => {
    deleted.push(reference.id);
    return deleteStored(reference);
  };
  return { configurationDriver, deleted };
}

async function selectConfiguration(
  fixture: Fixture,
  namespaceId: string,
  agentId: string,
  configurationId: string,
) {
  const switched = await fixture.requestChecked(
    AgentResponse,
    "PATCH",
    `/namespaces/${namespaceId}/agents/${agentId}`,
    {
      body: { configurationId },
    },
  );
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(switched.data.configurationId, configurationId);
}

async function createAgentConfiguration(fixture: Fixture, namespaceId: string) {
  const created = await fixture.requestChecked(
    ConfigurationResponse,
    "POST",
    `/namespaces/${namespaceId}/configurations`,
    {
      body: { kind: "agent", values: createHarnessConfiguration("codex", "gpt-6-astra") },
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.data.id;
}

export async function provisioningConfigurationId(pool: pg.Pool, workId: string) {
  const result = await pool.query<{ configuration_id: string | null }>(
    "SELECT configuration_id FROM occ.agent_provisioning_work WHERE work_id = $1",
    [workId],
  );
  assert.equal(result.rowCount, 1);
  return required(result.rows[0]).configuration_id;
}

async function assertConfigurationDeletionRefused(
  fixture: Fixture,
  namespaceId: string,
  configurationId: string,
  message: RegExp,
) {
  const path = `/namespaces/${namespaceId}/configurations/${configurationId}`;
  const refused = await fixture.request("DELETE", path);
  assertApiError(refused, 409, "RESOURCE_CONFLICT");
  assert.match(provisioningError(refused).message, message);
  const kept = await fixture.request("GET", path);
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
}

export function registerRetryCases() {
  test(
    "failed provisioning can retry through the API and resume without duplicating the Agent",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const computeDriver = createRuntimeComputeDriver();
      const configurationDriver = createProvisioningConfigurationDriver({
        id: "configuration-provisioning-retry",
      });
      const createExact = configurationDriver.createExact;
      const inspectExact = configurationDriver.inspectExact;
      let loseConfigurationReceipt = true;
      let allowConfigurationRecovery = false;
      configurationDriver.createExact = async (configuration) => {
        const created = await createExact(configuration);
        if (loseConfigurationReceipt) {
          loseConfigurationReceipt = false;
          throw new Error("synthetic Configuration receipt loss");
        }
        return created;
      };
      // Until recovery is allowed, the Configuration backend cannot answer the inspection either,
      // so the worker cannot observe the landed write and retries it as an unknown outcome.
      configurationDriver.inspectExact = async (configuration) => {
        if (!allowConfigurationRecovery) {
          throw new Error("synthetic Configuration read outage");
        }
        return inspectExact(configuration);
      };
      const fixture = await createFixture(context, { computeDriver, configurationDriver });
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const body = provisioningBody(sourceId);
      const admitted = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body,
        },
      );
      assert.equal(admitted.status, 202, JSON.stringify(admitted.body));

      await fixture.startWorker();
      const failed = await waitFor(
        "Agent provisioning to fail after losing the Configuration receipt",
        async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.status === "failed" ? observed.data : undefined;
        },
      );
      assert.equal(failed.phase, "admitted");
      assert.equal(failed.error?.code, "PROVISIONING_OUTCOME_UNKNOWN");
      assert.deepEqual(
        computeDriver.calls.map(({ operation }) => operation),
        [],
        "a pre-dispatch Configuration dependency failure must not reach transport effects",
      );
      const failedResources = await fixture.pool.query<{
        agents: number;
        configurations: number;
        revisions: number;
      }>(
        `SELECT
         (SELECT count(*)::integer FROM occ.agents WHERE namespace_id = $1) AS agents,
         (SELECT count(*)::integer FROM occ.configurations WHERE namespace_id = $1) AS configurations,
         (SELECT count(*)::integer FROM occ.agent_revisions WHERE namespace_id = $1) AS revisions`,
        [namespace.id],
      );
      assert.deepEqual(
        failedResources.rows[0],
        { agents: 0, configurations: 0, revisions: 0 },
        "Configuration backend creation must finish before the workflow creates an Agent",
      );
      await fixture.stopWorker();

      allowConfigurationRecovery = true;
      const retried = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "POST",
        `${admitted.data.provisioning.url}/retry`,
      );
      assert.equal(retried.status, 202, JSON.stringify(retried.body));
      assert.equal(retried.data.status, "queued");
      assert.equal(retried.data.phase, "admitted");

      const workId = admitted.data.provisioning.workId;
      const requeued = await waitFor("both provisioning requests", async () => {
        const observed = await fixture.pool.query<{ request_id: string | null }>(
          `SELECT details->'__occAuditMetadata'->>'requestId' AS request_id
         FROM occ.audit_events WHERE action = 'openclaw.controller_work.queued'
           AND details->>'workId' = $1 ORDER BY occurred_at, id`,
          [workId],
        );
        return observed.rows.length >= 2 ? observed : undefined;
      });
      assert.deepEqual(requeued.rows, [
        { request_id: admitted.body.meta.requestId },
        { request_id: retried.body.meta.requestId },
      ]);

      await fixture.startWorker();
      const succeeded = await waitFor("retried Agent provisioning to succeed", async () => {
        const observed = await fixture.requestChecked(
          AgentProvisioningStatusResponse,
          "GET",
          admitted.data.provisioning.url,
        );
        assert.equal(observed.status, 200, JSON.stringify(observed.body));
        return observed.data.status === "succeeded" ? handedOff(observed.data) : undefined;
      });
      assert.equal(succeeded.revisionId?.startsWith("rev_"), true);
      assert.match(succeeded.agentId, identifier("agt"));
      fixture.cancelProvisioningAtTeardown(namespace.id, succeeded.agentId);

      // Success names the persisted Agent and the worker claim that closed provisioning.
      const evidence = await waitFor("completed provisioning linked to its claim", async () => {
        const observed = await fixture.pool.query<{
          resource_kind: string | null;
          resource_id: string | null;
          work_state: string | null;
        }>(
          `SELECT result.resource_kind, result.resource_id, result.details->>'workState' AS work_state
         FROM occ.audit_events AS result
         JOIN occ.audit_events AS claim ON claim.id = result.details->>'attemptId'
         WHERE result.action = 'openclaw.controller_work.completed'
           AND result.details->>'workId' = $1 AND claim.details->>'workId' = $1
           AND claim.action = 'openclaw.controller_work.claimed'`,
          [workId],
        );
        return observed.rows.length >= 1 ? observed : undefined;
      });
      assert.deepEqual(evidence.rows, [
        { resource_kind: "agent", resource_id: succeeded.agentId, work_state: "succeeded" },
      ]);

      const agents = await fixture.pool.query<{ id: string }>(
        "SELECT id FROM occ.agents WHERE namespace_id = $1",
        [namespace.id],
      );
      assert.deepEqual(
        agents.rows.map(({ id }) => id),
        [succeeded.agentId],
        "retry must resume the accepted provisioning plan instead of creating a replacement Agent",
      );
      // No ownerRole is configured. Retrying must not manufacture an Agent grant for the
      // requester, whose bootstrap permissions would otherwise conceal an extra binding.
      const owners = await fixture.pool.query(
        `SELECT 1 FROM occ.iam_access_bindings
         WHERE namespace_id = $1 AND resource_kind = 'agent' AND resource_id = $2
           AND identity_subject_id = $3`,
        [namespace.id, succeeded.agentId, await fixture.administratorPrincipalId()],
      );
      assert.equal(owners.rowCount, 0);
      const revisions = await fixture.pool.query<{ id: string }>(
        "SELECT id FROM occ.agent_revisions WHERE namespace_id = $1 AND agent_id = $2",
        [namespace.id, succeeded.agentId],
      );
      assert.equal(revisions.rowCount, 1);
      assert.deepEqual(
        computeDriver.calls
          .filter(({ operation }) => operation === "provisionAgentRuntimeCredentials")
          .map(({ agentId }) => agentId),
        [succeeded.agentId],
      );
    },
  );
}

export function registerNameAndSourceCases() {
  test(
    "provisioning refuses a taken Agent name at admission; a same-name job admitted alongside fails permanently, says the name is taken and deletes the Configuration it wrote",
    { ...requiresPostgres, timeout: 120_000 },
    async (context) => {
      const configurationDriver = createProvisioningConfigurationDriver({
        id: "configuration-provisioning-duplicate-name",
      });
      const createExact = configurationDriver.createExact;
      const written: string[] = [];
      configurationDriver.createExact = async (configuration) => {
        written.push(configuration.id);
        return createExact(configuration);
      };
      const fixture = await createFixture(context, { configurationDriver });
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const name = `Duplicate ${randomUUID().slice(0, 8)}`;
      const provisionPath = `/namespaces/${namespace.id}/agents/provision`;
      // Admission refuses a name an Agent already has (finding 2420), so only requests admitted
      // before either job creates its Agent reach the worker's Agent insert, where the unique
      // name constraint refuses the later one. That job must report the cause instead of the
      // generic failure text.
      const bodies: ReturnType<typeof provisioningBody>[] = [];
      const admitted: { data: AgentProvisioningResponse["data"] }[] = [];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const body = provisioningBody(sourceId, { name });
        const response = await fixture.requestChecked(
          AgentProvisioningResponse,
          "POST",
          provisionPath,
          { body },
        );
        assert.equal(response.status, 202, JSON.stringify(response.body));
        bodies.push(body);
        admitted.push(response);
      }
      await fixture.startWorker();
      const outcomes = await waitFor("both same-name provisioning jobs to finish", async () => {
        const observed = await Promise.all(
          admitted.map((response) =>
            fixture.requestChecked(
              AgentProvisioningStatusResponse,
              "GET",
              response.data.provisioning.url,
            ),
          ),
        );
        for (const response of observed) {
          assert.equal(response.status, 200, JSON.stringify(response.body));
        }
        return observed.every(({ data }) => data.status === "succeeded" || data.status === "failed")
          ? observed.map(({ data }) => data)
          : undefined;
      });
      assert.deepEqual(outcomes.map(({ status }) => status).sort(), ["failed", "succeeded"]);
      const winner = outcomes.findIndex(({ status }) => status === "succeeded");
      const created = handedOff(required(outcomes[winner]));
      const duplicate = required(admitted[1 - winner]);
      fixture.cancelProvisioningAtTeardown(namespace.id, created.agentId);
      // The status read takes the job and the queue row in separate statements, so the
      // poll that first sees the failure can miss the recorded error. Read the settled job.
      const failed = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        duplicate.data.provisioning.url,
      );
      assert.equal(failed.status, 200, JSON.stringify(failed.body));
      assert.equal(failed.data.status, "failed");
      assert.deepEqual(failed.data.error, {
        code: "PROVISIONING_REJECTED",
        message: AGENT_NAME_CONFLICT,
      });

      // A resend of the admitted request returns its job before the name check, even though
      // that job's Agent now holds the name: a console whose first response was lost reads a
      // name 409 on retry as "never admitted" and would offer a fresh request for its own name.
      const resent = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        provisionPath,
        { body: bodies[winner] },
      );
      assert.equal(resent.status, 202, JSON.stringify(resent.body));
      assert.equal(
        resent.data.provisioning.workId,
        required(admitted[winner]).data.provisioning.workId,
      );

      // Now that the Agent exists, admission answers Agent create's 409 and queues no job.
      const refused = await fixture.request("POST", provisionPath, {
        body: provisioningBody(sourceId, { name }),
      });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(provisioningError(refused).code, "RESOURCE_CONFLICT");
      assert.equal(provisioningError(refused).message, AGENT_NAME_CONFLICT);
      // Resolve the Harness key before checking the name so renaming does not hide a missing key.
      const unboundBody = provisioningBody(sourceId, { name });
      unboundBody.harnessAuth.sourceId = `cs_${randomUUID()}`;
      const unbound = await fixture.request("POST", provisionPath, { body: unboundBody });
      assert.equal(unbound.status, 404, JSON.stringify(unbound.body));
      assert.equal(provisioningError(unbound).code, "NOT_FOUND");
      const jobs = await fixture.pool.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM occ.agent_provisioning_work WHERE namespace_id = $1",
        [namespace.id],
      );
      assert.equal(required(jobs.rows[0]).count, 2);
      const work = await fixture.pool.query<{
        state: ControllerWorkState;
        reason_code: string | null;
      }>(
        "SELECT state, reason_code FROM occ.controller_work WHERE work_kind = 'provisioning' AND namespace_id = $1 AND idempotency_key = $2",
        [namespace.id, duplicate.data.provisioning.workId],
      );
      assert.deepEqual(work.rows, [
        { state: "failed_permanent", reason_code: "PROVISIONING_REJECTED" },
      ]);
      const agents = await fixture.pool.query<{ id: string }>(
        "SELECT id FROM occ.agents WHERE namespace_id = $1",
        [namespace.id],
      );
      assert.deepEqual(
        agents.rows.map(({ id }) => id),
        [created.agentId],
      );

      // The worker wrote the duplicate's Configuration before the Agent insert refused it and
      // rolled back its record. The refusal deletes that unrecorded document (in Kubernetes, a
      // ConfigMap no Configuration answers for; finding 1395) and the job forgets it. The delete
      // runs before the refusal commits, so it is done once the job reads as failed.
      assert.equal(written.length, 2);
      assert.ok(written.includes(created.configurationId));
      const rejectedConfiguration = {
        namespaceId: namespace.id,
        id: required(written.find((id) => id !== created.configurationId)),
      };
      assert.equal(configurationDriver.stored(rejectedConfiguration), undefined);
      // The delete succeeded, so nothing stays marked for a later attempt to delete either.
      const rejectedRecord = await fixture.pool.query<{
        completed_phase: ProvisioningPhase;
        configuration_id: string | null;
        pending: boolean;
        receipt: boolean;
        marked: boolean;
      }>(
        `SELECT completed_phase, configuration_id, progress ? 'pendingEffect' AS pending,
                progress ? 'effectReceipt' AS receipt,
                progress ? 'unrecordedConfigurationId' AS marked
         FROM occ.agent_provisioning_work WHERE work_id = $1`,
        [duplicate.data.provisioning.workId],
      );
      assert.deepEqual(rejectedRecord.rows, [
        {
          completed_phase: "admitted",
          configuration_id: null,
          pending: false,
          receipt: false,
          marked: false,
        },
      ]);

      // The preflight probes the same name index: in this Namespace only, case as typed, and an
      // Agent being deleted keeps its name until it is gone. Another Namespace's names stay private.
      const preflight = (namespaceId: string, probe: unknown) =>
        fixture.request("POST", `/namespaces/${namespaceId}/agents/validate`, {
          body: { configuration: { kind: "agent", values: {} }, name: probe },
        });
      assert.equal((await preflight(namespace.id, name)).status, 409);
      assert.equal((await preflight(namespace.id, name.toLowerCase())).status, 204);
      await fixture.stopWorker();
      const other = await fixture.bootstrapNamespace();
      assert.equal((await preflight(other.id, name)).status, 204);

      // Once the name is free, a retry writes a new Configuration instead of trusting a receipt
      // for the deleted one, and provisioning completes with a readable Configuration.
      const agentPath = `/namespaces/${namespace.id}/agents/${created.agentId}`;
      const deleting = await fixture.request("DELETE", agentPath);
      assert.equal(deleting.status, 202, JSON.stringify(deleting.body));
      // With no worker running, the Agent stays deleting and its name stays taken.
      const whileDeleting = await preflight(namespace.id, name);
      assert.equal(whileDeleting.status, 409, JSON.stringify(whileDeleting.body));
      assert.equal(provisioningError(whileDeleting).message, AGENT_NAME_CONFLICT);
      await fixture.startWorker();
      await waitFor(
        "the first Agent deletion to finish",
        async () => {
          const observed = await fixture.request("GET", agentPath);
          return observed.status === 404 ? true : undefined;
        },
        30_000,
      );
      const retried = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "POST",
        `${duplicate.data.provisioning.url}/retry`,
      );
      assert.equal(retried.status, 202, JSON.stringify(retried.body));
      const succeeded = await waitFor("the retried provisioning to succeed", async () => {
        const observed = await fixture.requestChecked(
          AgentProvisioningStatusResponse,
          "GET",
          duplicate.data.provisioning.url,
        );
        assert.equal(observed.status, 200, JSON.stringify(observed.body));
        assert.notEqual(observed.data.status, "failed", JSON.stringify(observed.body));
        return observed.data.status === "succeeded" ? handedOff(observed.data) : undefined;
      });
      fixture.cancelProvisioningAtTeardown(namespace.id, succeeded.agentId);
      assert.equal(written.length, 3);
      assert.equal(succeeded.configurationId, written[2]);
      assert.notEqual(succeeded.configurationId, rejectedConfiguration.id);
      assert.notEqual(
        configurationDriver.stored({ namespaceId: namespace.id, id: succeeded.configurationId }),
        undefined,
      );
      assert.equal(configurationDriver.stored(rejectedConfiguration), undefined);
    },
  );

  test(
    "retry refuses a failed provisioning request after its model Source is deleted",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const configurationDriver = createProvisioningConfigurationDriver({
        id: "configuration-provisioning-source-delete",
      });
      let configurationOutage = true;
      const createExact = configurationDriver.createExact;
      const inspectExact = configurationDriver.inspectExact;
      // The outage answers no Configuration request, so the unknown create runs out of attempts.
      configurationDriver.createExact = async (configuration) => {
        if (configurationOutage) {
          throw new Error("synthetic Configuration outage");
        }
        return createExact(configuration);
      };
      configurationDriver.inspectExact = async (configuration) => {
        if (configurationOutage) {
          throw new Error("synthetic Configuration outage");
        }
        return inspectExact(configuration);
      };
      const fixture = await createFixture(context, { configurationDriver });
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const admitted = await requestAcceptedProvisioning(fixture, namespace.id, sourceId);
      const sourcePath = `/namespaces/${namespace.id}/credential-sources/${sourceId}`;

      await fixture.startWorker();
      const failed = await waitFor(
        "Agent provisioning to fail before its Configuration",
        async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.status === "failed" ? observed.data : undefined;
        },
      );
      await fixture.stopWorker();
      assert.equal(failed.phase, "admitted");

      // A failed plan has no owner that would ever remove it, so it does not block deletion.
      const deleted = await fixture.request("DELETE", sourcePath);
      assert.ok([200, 204].includes(deleted.status), JSON.stringify(deleted.body));

      // The plan can never run again: reading or retrying it names the deleted Source
      // instead of answering 404 for a job that exists.
      configurationOutage = false;
      const gone = `Credential source ${sourceId}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`;
      for (const [method, path] of [
        ["GET", admitted.data.provisioning.url],
        ["POST", `${admitted.data.provisioning.url}/retry`],
      ] as const) {
        const refused = await fixture.request(method, path);
        assertApiError(refused, 409, "RESOURCE_CONFLICT", method);
        assert.equal(provisioningError(refused).message, gone);
      }
      const work = await fixture.pool.query<{ state: ControllerWorkState }>(
        "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
        [admitted.data.provisioning.workId],
      );
      assert.deepEqual(
        work.rows,
        [{ state: "failed_permanent" }],
        "a refused retry queues nothing",
      );
    },
  );
}

export function registerConfigurationAndAccountCases() {
  test(
    "guided provisioning requires the issued Source instead of a ServiceAccount reference",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const fixture = await createFixture(context);
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const created = await fixture.requestChecked(
        ServiceAccountResponse,
        "POST",
        `/namespaces/${namespace.id}/service-accounts`,
        {
          body: { name: `provisioning-account-${randomUUID().slice(0, 8)}` },
        },
      );
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const account = created.data;
      const denied = await fixture.request("POST", `/namespaces/${namespace.id}/agents/provision`, {
        body: {
          ...provisioningBody(sourceId),
          harnessAuth: {
            method: "codex_pat",
            source: { kind: "service_account", namespaceId: namespace.id, id: account.id },
          },
        },
      });
      assertApiError(denied, 409, "RESOURCE_CONFLICT");
      assert.equal(
        provisioningError(denied).message,
        "Bind the issued ServiceAccount's Credential Source instead.",
      );
      // No queued request may hold the account after a refusal.
      const deleted = await fixture.request(
        "DELETE",
        `/namespaces/${namespace.id}/service-accounts/${account.id}`,
      );
      assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
    },
  );

  test(
    "a provisioned Agent's first Configuration is deletable after the Agent switches away",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const { configurationDriver, deleted } = recordingConfigurationDriver();
      const fixture = await createFixture(context, { configurationDriver });
      const namespace = await fixture.bootstrapNamespace();
      const created = required((await provisionAgents(fixture, namespace.id))[0]);
      const replacement = await createAgentConfiguration(fixture, namespace.id);
      await selectConfiguration(fixture, namespace.id, created.agentId, replacement);

      // No Agent selects the first Configuration, so the succeeded provisioning record
      // releases it and the ordinary deletion proceeds.
      const configurationPath = `/namespaces/${namespace.id}/configurations/${created.configurationId}`;
      const removed = await fixture.request("DELETE", configurationPath);
      assert.equal(removed.status, 204, JSON.stringify(removed.body));
      assert.deepEqual(deleted, [created.configurationId]);
      const gone = await fixture.request("GET", configurationPath);
      assert.equal(gone.status, 404, JSON.stringify(gone.body));
      assert.equal(await provisioningConfigurationId(fixture.pool, created.workId), null);
      const status = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        created.url,
      );
      assert.equal(status.status, 200, JSON.stringify(status.body));
      assert.equal(status.data.status, "succeeded");
      assert.equal(status.data.agentId, created.agentId);
      assert.equal(status.data.configurationId, undefined);
    },
  );

  test(
    "a provisioned Agent's first Configuration stays held while the Agent selects it, including after switching back",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const { configurationDriver, deleted } = recordingConfigurationDriver();
      const fixture = await createFixture(context, { configurationDriver });
      const namespace = await fixture.bootstrapNamespace();
      const created = required((await provisionAgents(fixture, namespace.id))[0]);
      const agentReference = /An Agent still references the Configuration/;
      await assertConfigurationDeletionRefused(
        fixture,
        namespace.id,
        created.configurationId,
        agentReference,
      );
      // The database refuses a release while the provisioned Agent selects the Configuration.
      await assert.rejects(
        fixture.pool.query<Record<string, unknown>>(
          "UPDATE occ.agent_provisioning_work SET configuration_id = NULL WHERE work_id = $1",
          [created.workId],
        ),
        { code: "23514", message: /terminal agent provisioning work is immutable/ },
      );

      const replacement = await createAgentConfiguration(fixture, namespace.id);
      // A release may only clear the Configuration, never move the record to another one.
      await assert.rejects(
        fixture.pool.query<Record<string, unknown>>(
          "UPDATE occ.agent_provisioning_work SET configuration_id = $2 WHERE work_id = $1",
          [created.workId, replacement],
        ),
        { code: "23514" },
      );
      await selectConfiguration(fixture, namespace.id, created.agentId, replacement);
      await selectConfiguration(fixture, namespace.id, created.agentId, created.configurationId);
      await assertConfigurationDeletionRefused(
        fixture,
        namespace.id,
        created.configurationId,
        agentReference,
      );
      assert.equal(
        await provisioningConfigurationId(fixture.pool, created.workId),
        created.configurationId,
      );
      assert.deepEqual(deleted, []);

      await selectConfiguration(fixture, namespace.id, created.agentId, replacement);
      const removed = await fixture.request(
        "DELETE",
        `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
      );
      assert.equal(removed.status, 204, JSON.stringify(removed.body));
      assert.deepEqual(deleted, [created.configurationId]);
    },
  );

  test(
    "a provisioned Configuration another Agent selects stays held after its own Agent switches away",
    { ...requiresPostgres, timeout: 90_000 },
    async (context) => {
      const { configurationDriver, deleted } = recordingConfigurationDriver();
      const fixture = await createFixture(context, { configurationDriver });
      const namespace = await fixture.bootstrapNamespace();
      const [first, second] = (await provisionAgents(fixture, namespace.id, 2)).map((agent) =>
        required(agent),
      );
      assert.ok(first && second);
      // Swap the two Agents' Configurations: each provisioned Configuration loses its own
      // Agent but is still selected by the other one.
      await selectConfiguration(fixture, namespace.id, first.agentId, second.configurationId);
      await selectConfiguration(fixture, namespace.id, second.agentId, first.configurationId);
      for (const provisioned of [first, second]) {
        await assertConfigurationDeletionRefused(
          fixture,
          namespace.id,
          provisioned.configurationId,
          /An Agent still references the Configuration/,
        );
        assert.equal(
          await provisioningConfigurationId(fixture.pool, provisioned.workId),
          provisioned.configurationId,
        );
      }
      assert.deepEqual(deleted, []);

      // Once the other Agent leaves too, the first provisioned Configuration is free.
      await selectConfiguration(fixture, namespace.id, second.agentId, second.configurationId);
      const removed = await fixture.request(
        "DELETE",
        `/namespaces/${namespace.id}/configurations/${first.configurationId}`,
      );
      assert.equal(removed.status, 204, JSON.stringify(removed.body));
      assert.deepEqual(deleted, [first.configurationId]);
      await assertConfigurationDeletionRefused(
        fixture,
        namespace.id,
        second.configurationId,
        /An Agent still references the Configuration/,
      );
    },
  );

  test(
    "a Namespace is deletable after a refused provisioning wrote and deleted its Configuration",
    { ...requiresPostgres, timeout: 90_000 },
    async (context) => {
      const fixture = await createFixture(context);
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const name = `Duplicate ${randomUUID().slice(0, 8)}`;
      // Admission refuses a name an Agent already has (finding 2420), so both same-name requests
      // are admitted before the worker runs; the later Agent insert hits the name conflict.
      const admitted: { data: AgentProvisioningResponse["data"] }[] = [];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await fixture.requestChecked(
          AgentProvisioningResponse,
          "POST",
          `/namespaces/${namespace.id}/agents/provision`,
          { body: provisioningBody(sourceId, { name }) },
        );
        assert.equal(response.status, 202, JSON.stringify(response.body));
        admitted.push(response);
      }
      await fixture.startWorker();
      try {
        const outcomes = await waitFor("both same-name provisioning jobs to finish", async () => {
          const observed = await Promise.all(
            admitted.map((response) =>
              fixture.requestChecked(
                AgentProvisioningStatusResponse,
                "GET",
                response.data.provisioning.url,
              ),
            ),
          );
          for (const response of observed) {
            assert.equal(response.status, 200, JSON.stringify(response.body));
          }
          return observed.every(
            ({ data }) => data.status === "succeeded" || data.status === "failed",
          )
            ? observed.map(({ data }) => data)
            : undefined;
        });
        assert.deepEqual(outcomes.map(({ status }) => status).sort(), ["failed", "succeeded"]);
        const winner = outcomes.findIndex(({ status }) => status === "succeeded");
        const created = handedOff(required(outcomes[winner]));
        const duplicate = required(admitted[1 - winner]);
        await waitFor("duplicate-name Agent provisioning to fail", async () => {
          const work = await fixture.pool.query<{ state: ControllerWorkState }>(
            "SELECT state FROM occ.controller_work WHERE idempotency_key = $1",
            [duplicate.data.provisioning.workId],
          );
          return work.rows[0]?.state === "failed_permanent" ? true : undefined;
        });

        // The worker wrote the Configuration through its Driver and recorded the receipt,
        // then the Agent insert hit the name conflict and rolled back the metadata. The
        // refusal deleted that write and the job forgot it, so nothing remains in flight.
        const failed = await fixture.pool.query<{
          status: AgentProvisioningRecord["status"];
          completed_phase: ProvisioningPhase;
          pending: boolean;
          receipt: boolean;
        }>(
          `SELECT status, completed_phase, progress ? 'pendingEffect' AS pending,
                  progress ? 'effectReceipt' AS receipt
           FROM occ.agent_provisioning_work WHERE work_id = $1`,
          [duplicate.data.provisioning.workId],
        );
        assert.deepEqual(failed.rows, [
          { status: "failed", completed_phase: "admitted", pending: false, receipt: false },
        ]);

        // Empty the Namespace of everything else, as an administrator would.
        const agentPath = `/namespaces/${namespace.id}/agents/${created.agentId}`;
        const deleting = await fixture.request("DELETE", agentPath);
        assert.equal(deleting.status, 202, JSON.stringify(deleting.body));
        await waitFor(
          "the first Agent deletion to finish",
          async () => {
            const observed = await fixture.request("GET", agentPath);
            return observed.status === 404 ? true : undefined;
          },
          30_000,
        );
        const configuration = await fixture.request(
          "DELETE",
          `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
        );
        assert.ok(
          [200, 204, 404].includes(configuration.status),
          JSON.stringify(configuration.body),
        );
        const removed = await fixture.request(
          "DELETE",
          `/namespaces/${namespace.id}/credential-sources/${sourceId}`,
        );
        assert.ok([200, 204].includes(removed.status), JSON.stringify(removed.body));

        const deleted = await fixture.requestChecked(
          NamespaceResponse,
          "DELETE",
          `/namespaces/${namespace.id}`,
        );
        assert.equal(deleted.status, 202, JSON.stringify(deleted.body));
        assert.equal(deleted.data.status, "deleting");
      } finally {
        await fixture.stopWorker();
      }
    },
  );
}

export function registerRetainedPlanCase() {
  test(
    "failed provisioning keeps the accepted plan reserved until retry or deletion",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const computeDriver = createRuntimeComputeDriver();
      const provisionRuntimeCredentials = computeDriver.provisionAgentRuntimeCredentials;
      const getRuntimeCredentialStatus = computeDriver.getAgentRuntimeCredentialStatus;
      let failTransportSettlement = true;
      let reportTransportConfigured = false;
      computeDriver.provisionAgentRuntimeCredentials = async (...args) => {
        const status = await provisionRuntimeCredentials(...args);
        if (failTransportSettlement) {
          throw new Error("synthetic transport settlement failure");
        }
        return status;
      };
      computeDriver.getAgentRuntimeCredentialStatus = async (...args) =>
        reportTransportConfigured
          ? getRuntimeCredentialStatus(...args)
          : { transportConfigured: false };
      const fixture = await createFixture(context, { computeDriver });
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const body = provisioningBody(sourceId);
      const admitted = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body,
        },
      );
      assert.equal(admitted.status, 202, JSON.stringify(admitted.body));

      await fixture.startWorker();
      const failed = await waitFor(
        "Agent provisioning to fail after transport effect",
        async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.status === "failed" ? observed.data : undefined;
        },
      );
      assert.equal(failed.phase, "configuration");
      assert.equal(failed.error?.code, "PROVISIONING_OUTCOME_UNKNOWN");
      assert.match(required(failed.agentId), identifier("agt"));
      assert.match(required(failed.configurationId), identifier("cfg"));
      fixture.cancelProvisioningAtTeardown(namespace.id, required(failed.agentId));
      await fixture.stopWorker();

      const configuration = await fixture.requestChecked(
        ConfigurationResponse,
        "GET",
        `/namespaces/${namespace.id}/configurations/${failed.configurationId}`,
      );
      assert.equal(configuration.status, 200, JSON.stringify(configuration.body));

      // Another Agent cannot take over the reserved Configuration either.
      const otherConfiguration = await fixture.requestChecked(
        ConfigurationResponse,
        "POST",
        `/namespaces/${namespace.id}/configurations`,
        { body: { kind: "agent", values: {} } },
      );
      assert.equal(otherConfiguration.status, 201, JSON.stringify(otherConfiguration.body));
      const other = await fixture.requestChecked(
        AgentResponse,
        "POST",
        `/namespaces/${namespace.id}/agents`,
        {
          body: { name: "unreserved-agent", configurationId: otherConfiguration.data.id },
        },
      );
      assert.equal(other.status, 201, JSON.stringify(other.body));
      const borrowed = [
        await fixture.request("POST", `/namespaces/${namespace.id}/agents`, {
          body: { name: "borrowing-agent", configurationId: failed.configurationId },
        }),
        await fixture.request("PATCH", `/namespaces/${namespace.id}/agents/${other.data.id}`, {
          body: { configurationId: failed.configurationId },
        }),
      ];
      assert.deepEqual(
        borrowed.map((response) => [response.status, provisioningError(response).message]),
        [
          [
            409,
            "The Configuration is reserved for provisioning and is not available for this operation.",
          ],
          [
            409,
            "The Configuration is reserved for provisioning and is not available for this operation.",
          ],
        ],
      );

      const reserved = [
        await fixture.request(
          "POST",
          `/namespaces/${namespace.id}/agents/${failed.agentId}/runtime-credentials`,
          { body: {} },
        ),
        await fixture.request(
          "POST",
          `/namespaces/${namespace.id}/agents/${failed.agentId}/deploy`,
          { body: { development: true } },
        ),
        await fixture.request("PATCH", `/namespaces/${namespace.id}/agents/${failed.agentId}`, {
          body: { configurationId: failed.configurationId },
        }),
        await fixture.request(
          "PATCH",
          `/namespaces/${namespace.id}/configurations/${failed.configurationId}`,
          {
            body: {
              values: configuration.data.values,
              secretBindings: configuration.data.secretBindings,
              expectedGeneration: configuration.data.generation,
            },
          },
        ),
      ];
      assert.deepEqual(
        reserved.map(({ status }) => status),
        [409, 409, 409, 409],
        "failed pre-handoff provisioning must reserve direct credential, deploy, Agent, and Configuration mutations",
      );
      const agentReserved =
        "The Agent is reserved for provisioning. Stop or delete it, or retry its failed provisioning request.";
      assert.deepEqual(
        reserved.map((response) => {
          const error = provisioningError(response);
          return [error.code, error.message];
        }),
        [
          ["RESOURCE_CONFLICT", agentReserved],
          ["RESOURCE_CONFLICT", agentReserved],
          ["RESOURCE_CONFLICT", agentReserved],
          [
            "RESOURCE_CONFLICT",
            "The Configuration is reserved for provisioning and is not available for this operation.",
          ],
        ],
        "each refusal names the provisioning reservation, not a duplicate",
      );
      // Without the stale-generation detail, the console shows this refusal instead of offering a
      // Reload draft that would meet it again (finding 1511).
      assert.equal(provisioningError(reserved[3]!).details, undefined);
      // The transport write has no receipt, so the failed job still counts as in flight.
      const occupied = await fixture.request("DELETE", `/namespaces/${namespace.id}`);
      assert.equal(occupied.status, 409, JSON.stringify(occupied.body));
      assert.match(provisioningError(occupied).message, /pending Agent provisioning\.$/);

      failTransportSettlement = false;
      reportTransportConfigured = true;
      const retried = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "POST",
        `${admitted.data.provisioning.url}/retry`,
      );
      assert.equal(retried.status, 202, JSON.stringify(retried.body));
      assert.equal(retried.data.status, "queued");
      assert.equal(retried.data.error, undefined);

      await fixture.startWorker();
      const succeeded = await waitFor(
        "transport-recovered Agent provisioning to succeed",
        async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.status === "succeeded" ? handedOff(observed.data) : undefined;
        },
      );
      assert.equal(succeeded.revisionId?.startsWith("rev_"), true);

      const revisions = await fixture.pool.query<{ id: string }>(
        "SELECT id FROM occ.agent_revisions WHERE namespace_id = $1 AND agent_id = $2",
        [namespace.id, failed.agentId],
      );
      assert.equal(revisions.rowCount, 1);

      // A claim before Agent creation belongs to the Namespace. Once the checkpoint
      // names the Agent, its failed attempt and the retry belong on that Agent alone.
      const workId = admitted.data.provisioning.workId;
      const attempts = await waitFor("provisioning claim and settlement records", async () => {
        const { rows } = await fixture.pool.query<{
          id: string;
          resource_kind: string;
          resource_id: string;
          action: string;
          attempt_id: string;
        }>(
          `SELECT id, resource_kind, resource_id, action, details->>'attemptId' AS attempt_id
           FROM occ.audit_events WHERE details->>'workId' = $1
             AND action IN ('openclaw.controller_work.claimed', 'reconcile', 'openclaw.controller_work.completed')
           ORDER BY occurred_at, id`,
          [workId],
        );
        const first = rows.find((row) => row.action === "openclaw.controller_work.claimed");
        const failure = rows.find((row) => row.action === "reconcile");
        const completed = rows.find((row) => row.action === "openclaw.controller_work.completed");
        const retry = rows.find((row) => row.id === completed?.attempt_id);
        return first && failure && retry && completed
          ? { first, failure, retry, completed }
          : undefined;
      });
      assert.equal(attempts.first.resource_kind, "namespace");
      assert.equal(attempts.first.resource_id, namespace.id);
      assert.notEqual(attempts.retry.id, attempts.first.id);

      await grantProvisioningAuditRead(fixture, namespace.id, [succeeded.agentId, other.data.id]);
      const read = async (agentId: string) => {
        const audit = await fixture.requestChecked(
          AgentAuditResponse,
          "GET",
          `/namespaces/${namespace.id}/agents/${agentId}/audit-events`,
        );
        assert.equal(audit.status, 200);
        return audit.data.events;
      };
      const own = await read(succeeded.agentId);
      const peer = await read(other.data.id);
      assert.ok(!own.some(({ id }) => id === attempts.first.id));
      for (const [record, event] of [
        [attempts.retry, "work_claimed"],
        [attempts.failure, "work_result"],
        [attempts.completed, "work_completed"],
      ] as const) {
        assert.equal(own.find(({ id }) => id === record.id)?.event, event);
        assert.ok(!peer.some(({ id }) => id === record.id));
      }
    },
  );
}
