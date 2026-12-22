import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import pg from "pg";

import { runtimeAuditReplayVerifier } from "../../packages/audit/src/index.ts";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { credential, startListener } from "./postgres-agent-audit-gateway-case.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

const POLICY_ROUTE = "/internal/runtime-audit/capture-policy";

function createCountingState(pool: pg.Pool) {
  const executedStatements: string[] = [];
  const countingPool = {
    async connect() {
      const client = await pool.connect();
      return {
        query(statement: string, parameters?: readonly unknown[]) {
          executedStatements.push(statement);
          return client.query(statement, parameters as unknown[] | undefined);
        },
        release(discard?: boolean) {
          client.release(discard);
        },
        on(event: "error", listener: (error: Error) => void) {
          client.on(event, listener);
        },
        removeListener(event: "error", listener: (error: Error) => void) {
          client.removeListener(event, listener);
        },
      };
    },
    async end() {},
  };
  const state = new PostgresPlatformState(countingPool);
  return {
    state,
    resetStatements() {
      executedStatements.length = 0;
    },
    statements() {
      return [...executedStatements];
    },
  };
}

/**
 * Verifies that runtime capture-policy polling runs as a single lock-free read
 * statement with exact grant, Agent lifecycle, and policy-precedence semantics.
 */
export async function checkRuntimeCapturePolicyRead(
  t: TestContext,
  fixture: Fixture,
  migrationUrl: string,
) {
  const { namespace, agent, revision } = await fixture.deployAgent("Runtime capture policy read");
  const { endpoint, postResponse } = await startListener(t, fixture.app);
  const { grant, token } = credential(revision, "openclaw");
  await fixture.state.registerGatewayRuntimeGrant(grant, {
    endpoint,
    replayVerifier: runtimeAuditReplayVerifier(token),
  });

  const counting = createCountingState(fixture.pool);
  const migrator = new pg.Client({ connectionString: migrationUrl });
  const locker = new pg.Client({ connectionString: migrationUrl });
  await migrator.connect();
  await locker.connect();

  const installationId = fixture.controller.installation.id;
  const installationPolicyPath = "/installation/audit-capture-policy";
  const namespacePolicyPath = `/namespaces/${namespace.id}/audit-capture-policy`;

  const readSingleStatement = async (tokenDigest: string, source: string | undefined) => {
    counting.resetStatements();
    const policy = await counting.state.gatewayRuntimeCapturePolicy(tokenDigest, source);
    const statements = counting.statements();
    assert.equal(
      statements.length,
      1,
      `Expected exactly 1 SQL statement, ran ${statements.length}: ${statements.join(" ; ")}`,
    );
    assert.doesNotMatch(
      statements[0]!,
      /\bFOR\s+(?:KEY\s+)?(?:SHARE|UPDATE)\b/i,
      "capture-policy read must not acquire row locks",
    );
    return policy;
  };

  try {
    // 1) Unconfigured policy (no installation_audit_capture_policy row) returns default "off".
    await migrator.query(
      "DELETE FROM occ.namespace_audit_capture_policy WHERE installation_id = $1",
      [installationId],
    );
    await migrator.query(
      "DELETE FROM occ.installation_audit_capture_policy WHERE installation_id = $1",
      [installationId],
    );
    assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
      version: "off",
      enabled: false,
    });
    const unconfiguredHttp = await postResponse({}, token, "openclaw", POLICY_ROUTE);
    assert.equal(unconfiguredHttp.status, 200, unconfiguredHttp.body);
    assert.deepEqual(JSON.parse(unconfiguredHttp.body), { version: "off", enabled: false });

    // 2) Installation policy enabled (no namespace override row) returns full effective limits.
    const savedInstallation = await fixture.inject("PUT", installationPolicyPath, {
      enabled: true,
      allowNamespaceOverride: true,
      allowAuditDeletion: false,
      contentRetentionDays: 7,
      maxItemBytes: 2048,
      capacityBytes: 8192,
    });
    assert.equal(savedInstallation.statusCode, 200, savedInstallation.body);
    const installationVersion = savedInstallation.json().data.version as string;
    assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
      version: installationVersion,
      enabled: true,
      contentRetentionDays: 7,
      maxItemBytes: 2048,
      capacityBytes: 8192,
    });
    const enabledHttp = await postResponse({}, token, "openclaw", POLICY_ROUTE);
    assert.equal(enabledHttp.status, 200, enabledHttp.body);
    assert.deepEqual(JSON.parse(enabledHttp.body), {
      version: installationVersion,
      enabled: true,
      maxItemBytes: 2048,
    });

    // 3) Namespace override disabled narrows capture and composes version.
    const nsDisabled = await fixture.inject("PUT", namespacePolicyPath, { enabled: false });
    assert.equal(nsDisabled.statusCode, 200, nsDisabled.body);
    const nsDisabledVersion = nsDisabled.json().data.override.version as string;
    assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
      version: `${installationVersion}.${nsDisabledVersion}`,
      enabled: false,
    });

    // 4) Namespace override enabled re-enables capture with installation limits.
    const nsEnabled = await fixture.inject("PUT", namespacePolicyPath, { enabled: true });
    assert.equal(nsEnabled.statusCode, 200, nsEnabled.body);
    const nsEnabledVersion = nsEnabled.json().data.override.version as string;
    assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
      version: `${installationVersion}.${nsEnabledVersion}`,
      enabled: true,
      contentRetentionDays: 7,
      maxItemBytes: 2048,
      capacityBytes: 8192,
    });

    // 5) Lock-free read completes without waiting while another transaction holds FOR UPDATE
    //    row locks on the Agent, grant, and installation capture-policy rows.
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR UPDATE", [
      namespace.id,
      agent.id,
    ]);
    await locker.query(
      "SELECT token_digest FROM occ.gateway_runtime_audit_grants WHERE token_digest = $1 FOR UPDATE",
      [grant.tokenDigest],
    );
    await locker.query(
      "SELECT installation_id FROM occ.installation_audit_capture_policy WHERE installation_id = $1 FOR UPDATE",
      [installationId],
    );
    try {
      assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
        version: `${installationVersion}.${nsEnabledVersion}`,
        enabled: true,
        contentRetentionDays: 7,
        maxItemBytes: 2048,
        capacityBytes: 8192,
      });
    } finally {
      await locker.query("ROLLBACK");
    }

    // 6) Disabling allowNamespaceOverride ignores the retained namespace policy row.
    const disallowOverride = await fixture.inject("PUT", installationPolicyPath, {
      enabled: true,
      allowNamespaceOverride: false,
      allowAuditDeletion: false,
      contentRetentionDays: 7,
      maxItemBytes: 2048,
      capacityBytes: 8192,
    });
    assert.equal(disallowOverride.statusCode, 200, disallowOverride.body);
    const disallowedVersion = disallowOverride.json().data.version as string;
    assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
      version: disallowedVersion,
      enabled: true,
      contentRetentionDays: 7,
      maxItemBytes: 2048,
      capacityBytes: 8192,
    });

    // 7) Installation policy disabled with allowNamespaceOverride=true still composes version
    //    with the retained namespace row while keeping capture disabled.
    const disabledWithOverride = await fixture.inject("PUT", installationPolicyPath, {
      enabled: false,
      allowNamespaceOverride: true,
      allowAuditDeletion: false,
    });
    assert.equal(disabledWithOverride.statusCode, 200, disabledWithOverride.body);
    const disabledVersion = disabledWithOverride.json().data.version as string;
    assert.deepEqual(await readSingleStatement(grant.tokenDigest, "openclaw"), {
      version: `${disabledVersion}.${nsEnabledVersion}`,
      enabled: false,
    });

    // 8) Mismatched runtime source or unknown token digest returns undefined (HTTP 401).
    assert.equal(await readSingleStatement(grant.tokenDigest, "codex"), undefined);
    assert.equal(await readSingleStatement(grant.tokenDigest, undefined), undefined);
    assert.equal(await readSingleStatement("0".repeat(64), "openclaw"), undefined);
    const wrongSourceHttp = await postResponse({}, token, "codex", POLICY_ROUTE);
    assert.equal(wrongSourceHttp.status, 401, wrongSourceHttp.body);

    // 9) Stopping the Agent and revoking its grant denies capture-policy polling.
    const stopResponse = await fixture.inject(
      "POST",
      `/namespaces/${namespace.id}/agents/${agent.id}/stop`,
    );
    assert.equal(stopResponse.statusCode, 202, stopResponse.body);
    await fixture.state.removeGatewayRuntimeGrant(grant);
    assert.equal(await readSingleStatement(grant.tokenDigest, "openclaw"), undefined);
    const revokedHttp = await postResponse({}, token, "openclaw", POLICY_ROUTE);
    assert.equal(revokedHttp.status, 401, revokedHttp.body);

    // 10) Non-active Agent (status = 'deleting') rejects even while a grant row still exists.
    const secondGrant = credential(revision, "openclaw");
    await fixture.state.registerGatewayRuntimeGrant(secondGrant.grant, {
      endpoint,
      replayVerifier: runtimeAuditReplayVerifier(secondGrant.token),
    });
    assert.deepEqual(await readSingleStatement(secondGrant.grant.tokenDigest, "openclaw"), {
      version: `${disabledVersion}.${nsEnabledVersion}`,
      enabled: false,
    });
    await migrator.query(
      "UPDATE occ.agents SET status = 'deleting', desired_runtime_state = 'stopped' WHERE namespace_id = $1 AND id = $2",
      [namespace.id, agent.id],
    );
    assert.equal(await readSingleStatement(secondGrant.grant.tokenDigest, "openclaw"), undefined);
    const deletingHttp = await postResponse({}, secondGrant.token, "openclaw", POLICY_ROUTE);
    assert.equal(deletingHttp.status, 401, deletingHttp.body);
  } finally {
    await locker.query("ROLLBACK").catch(() => {});
    await locker.end();
    await migrator.end();
    await counting.state.auditDelivery.close(500);
  }
}
