import { importStorage } from "./postgres-agent-provisioning-import-storage.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import { exerciseClaimedGatewayRepair } from "./postgres-agent-provisioning-repair-claim-case.ts";
import { exerciseSettledConfigurationExpiry } from "./postgres-agent-provisioning-settled-write-case.ts";
import { exerciseGatewayImportHandoff } from "./postgres-agent-provisioning-restore-case.ts";
import {
  createFixture,
  createModelSource,
  provisioningBody,
} from "./postgres-agent-provisioning-setup.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

// This workflow retains revisions bound to the OpenShell Credential Proxy.
// It needs its own migrated database: other cases switch or remove that Proxy.
test(
  "managed OpenShell admits dedicated OpenClaw with user namespaces and reports the queued work",
  { ...requiresPostgres, timeout: 120_000 },
  async (context) => {
    // Managed OpenShell initializes the workspace inside the Sandbox. Enabling user
    // namespaces must not prevent the API from persisting a dedicated provisioning request.
    const storage = await importStorage(context);
    const drivers = { configurationDriver: storage.driver };
    const openShell = await openShellDelivery(context, true);
    const computeDriver = createRuntimeComputeDriver(openShell);
    const fixture = await createFixture(context, { ...drivers, openShell, computeDriver });
    const namespace = await fixture.bootstrapNamespace();
    storage.bind(namespace.id);
    const sourceId = await createModelSource(fixture, namespace.id, "openai");
    await exerciseGatewayImportHandoff(fixture, computeDriver, namespace.id, sourceId, storage);
    // The ordinary path in the same Namespace still queues without an import confirmation.
    const body = provisioningBody(sourceId);
    body.configuration.values = createHarnessConfiguration("openclaw", "gpt-5");
    const admitted = fixture.readResponse(
      AgentProvisioningResponse,
      await fixture.request("POST", `/namespaces/${namespace.id}/agents/provision`, { body }),
    );
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    assert.ok(admitted.data);
    // No worker runs here; a later test's worker must not run this job with its Drivers.
    fixture.cancelQueuedWorkAtTeardown(
      admitted.data.provisioning.workId,
      "OpenShell admission case ends at the status read",
    );
    const status = await fixture.requestChecked(
      AgentProvisioningStatusResponse,
      "GET",
      admitted.data.provisioning.url,
    );
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.ok(status.data);
    assert.equal(status.data.workId, admitted.data.provisioning.workId);
  },
);

test(
  "claimed Gateway repair keeps its lease during a slow receipt read",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) =>
    exerciseClaimedGatewayRepair(context, await openShellDelivery(context, true), "healthy"),
);

test(
  "claimed Gateway repair refuses preparation when the receipts are rejected",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) =>
    exerciseClaimedGatewayRepair(context, await openShellDelivery(context, true), "refused"),
);

test(
  "claimed Gateway repair aborts a blocked receipt read when its database lease expires",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) =>
    exerciseClaimedGatewayRepair(context, await openShellDelivery(context, true), "expired"),
);

test(
  "claimed Gateway repair aborts a blocked receipt read on worker shutdown",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) =>
    exerciseClaimedGatewayRepair(context, await openShellDelivery(context, true), "shutdown"),
);

test(
  "expired Gateway import compensates a Configuration whose exact receipt was already settled",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) =>
    exerciseSettledConfigurationExpiry(context, await openShellDelivery(context, true)),
);
