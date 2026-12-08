import assert from "node:assert/strict";
import test from "node:test";

import { AgentProvisioningStatusResponse } from "../../packages/contracts/src/api/resources.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import {
  admitProvisioning,
  createFixture,
  handedOff,
} from "./postgres-agent-provisioning-setup.ts";

test(
  "guided provisioning grants the requester ownership of the Agent and Configuration",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    const fixture = await createFixture(context, {
      iam: controllerIAMConfiguration(defaultUsersIAM()),
    });
    const requester = await fixture.administratorPrincipalId();
    const { namespace, provisioning } = await admitProvisioning(fixture);
    await fixture.startWorker({ stopAtHandoff: provisioning.workId });
    const created = await waitFor("the worker to create both resources", async () => {
      const { data } = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        provisioning.url,
      );
      assert.notEqual(data.status, "failed", JSON.stringify(data.error));
      return data.revisionId === undefined ? undefined : handedOff(data);
    });

    fixture.cancelProvisioningAtTeardown(namespace.id, created.agentId);

    // Guided provisioning requires an administrator. Their existing grants would mask
    // missing Owner bindings if we checked only whether they can edit the new resources.
    const owners = await fixture.pool.query(
      `SELECT resource_kind, resource_id, identity_subject_id
       FROM occ.iam_access_bindings
       WHERE namespace_id = $1 AND role_id = 'role_config_owner'
         AND resource_kind IN ('agent', 'configuration')
       ORDER BY resource_kind`,
      [namespace.id],
    );
    assert.deepEqual(owners.rows, [
      { resource_kind: "agent", resource_id: created.agentId, identity_subject_id: requester },
      {
        resource_kind: "configuration",
        resource_id: created.configurationId,
        identity_subject_id: requester,
      },
    ]);
  },
);
