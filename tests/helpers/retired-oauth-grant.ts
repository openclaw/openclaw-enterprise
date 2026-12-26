import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { RenewableAccessTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import type { PrivateSecretRef } from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { OpenClawController, PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { withPool } from "./postgres-database.mjs";
import { createTestSecretDriver } from "./secret-driver.ts";

interface SavedGrant {
  credential_source_id: string;
  secret_ref: PrivateSecretRef;
  scheduled_version: string;
}

function privateGrant(grant: SavedGrant, renewAt: Date) {
  return JSON.stringify({
    phase: "ready",
    version: grant.scheduled_version,
    accessToken: randomUUID(),
    refreshToken: randomUUID(),
    grantedScopes: [],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    renewAt: renewAt.toISOString(),
  });
}

async function grantAccountOwnerAccess(
  state: PostgresPlatformState,
  iam: NativeIAMDriver,
  namespaceId: string,
  sourceId: string,
  actorId: string,
) {
  await state.transact(async ({ iamPolicy: policy }) => {
    const role = await iam.createNamespaceRole(
      { policy },
      {
        id: "role_" + randomUUID(),
        namespaceId,
        name: "Connected account owner",
        permissions: [
          { resourceKind: "namespace", action: "read" },
          { resourceKind: "credential_source", action: "read" },
          { resourceKind: "credential_source", action: "operate" },
          { resourceKind: "credential_source", action: "update" },
        ],
      },
    );
    for (const resource of [
      { kind: "namespace" as const, id: namespaceId },
      { kind: "credential_source" as const, id: sourceId },
    ]) {
      await iam.createNamespaceAccessBinding(
        { policy },
        {
          id: "binding_" + randomUUID(),
          namespaceId,
          roleId: role.id,
          subjectKind: "identity",
          subjectId: actorId,
          resourceKind: resource.kind,
          resourceId: resource.id,
        },
      );
    }
  });
}

async function assertRenewalStopped(pool: pg.Pool, namespaceId: string, sourceId: string) {
  // An empty due queue alone cannot distinguish a stopped schedule from a future retry.
  const { rows } = await pool.query(
    `SELECT next_refresh_at FROM occ.connection_token_custody
     WHERE namespace_id = $1 AND credential_source_id = $2`,
    [namespaceId, sourceId],
  );
  assert.deepEqual(rows, [{ next_refresh_at: null }]);
}

/** Exercise the upgraded account through the same controller and TokenService used after restart. */
export async function assertRetiredOAuthGrantRequiresConsent({
  applicationUrl,
  installationId,
  namespaceId,
  instanceId,
  actorId,
  template,
  device,
}: {
  applicationUrl: string;
  installationId: string;
  namespaceId: string;
  instanceId: string;
  actorId: string;
  template: SavedGrant;
  device: SavedGrant;
}) {
  const { credential_source_id: sourceId, secret_ref: secretRef } = template;

  async function checkGrant(pool: pg.Pool) {
    const state = new PostgresPlatformState(pool);
    const installation = await state.loadInstallation();
    assert.ok(installation);
    const controller = new OpenClawController(installation, { state });
    const iam = new NativeIAMDriver(state);
    controller.registerDriver(iam);
    controller.selectDriver("iam", iam.id);
    const sourceRef = { kind: "credential_source" as const, namespaceId, id: sourceId };
    await grantAccountOwnerAccess(state, iam, namespaceId, sourceId, actorId);

    // Keep a still-valid pre-upgrade credential in the private store. Neither its
    // remaining lifetime nor another renewal attempt can authorize new delivery.
    const store = createTestSecretDriver();
    const saved = privateGrant(template, new Date(Date.now() + 3_000_000));
    await store.create(secretRef, saved);
    await store.create(device.secret_ref, privateGrant(device, new Date(0)));
    const renewedDeviceToken = randomUUID();
    const owner = new OCCTokenServiceDriver(
      "occ-token-service",
      installationId,
      store,
      instanceId,
      state,
      undefined,
      new RenewableAccessTokens(
        state,
        store,
        controller.resolveConnectionClient.bind(controller),
        async ({ attempt }) => {
          await attempt.claim();
          attempt.sending();
          return {
            accessToken: renewedDeviceToken,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            grantedScopes: [],
          };
        },
      ),
    );
    assert.equal(
      await controller.activateTokenServiceInstance(owner.id, "fixture-store"),
      instanceId,
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);

    const source = await controller.readCredentialSource(actorId, namespaceId, sourceId);
    assert.deepEqual(source.status, {
      state: "failed",
      refresh: {
        state: "failed",
        failureCode: "consent_upgrade_required",
        recoveryAction: "reauthorize",
      },
    });
    const listed = await controller.listCredentialSources(actorId, namespaceId);
    assert.deepEqual(listed.find(({ id }) => id === sourceId)?.status, source.status);
    await assert.rejects(
      owner.resolveCredential(
        { sourceRef, tokenServiceInstanceId: instanceId },
        AbortSignal.timeout(5000),
      ),
      /access token is unavailable/,
    );
    await assert.rejects(
      controller.rotateCredentialSource(actorId, { namespaceId, credentialSourceId: sourceId }),
      /consent_upgrade_required/,
    );
    await assertRenewalStopped(pool, namespaceId, sourceId);

    // An older process can leave a late wake. Maintenance must stop it without
    // exchanging a token or adding the account back to the retry queue.
    await state.transact(({ oauthCredentials }) =>
      oauthCredentials.recordTokenSchedule(namespaceId, sourceId, "due"),
    );
    assert.equal((await owner.maintainAccessTokenSources(10)).failed, false);
    await assertRenewalStopped(pool, namespaceId, sourceId);
    assert.equal(await store.withValue(secretRef, async (value) => value === saved), true);

    // The same maintenance pass still renews the unrelated device grant.
    const renewed = await owner.resolveCredential(
      {
        sourceRef: { ...sourceRef, id: device.credential_source_id },
        tokenServiceInstanceId: instanceId,
      },
      AbortSignal.timeout(5000),
    );
    assert.ok(renewed.credential === renewedDeviceToken);

    // An owner can disconnect without general permission to delete Sources.
    await controller.deleteCredentialSource(actorId, namespaceId, sourceId, () => ({
      id: "aud_" + randomUUID(),
      installationId,
      namespaceId,
      actorId,
      occurredAt: new Date().toISOString(),
      kind: "mutation",
      action: "openclaw.credential_sources.delete",
      resource: sourceRef,
      outcome: "success",
    }));
    assert.equal(
      await state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(namespaceId, sourceId),
      ),
      undefined,
    );
    await assert.rejects(
      store.withValue(secretRef, async () => true),
      /does not exist/,
    );
  }

  // Keep pg's default capacity and wait for every client before the caller drops the database.
  await withPool(applicationUrl, checkGrant, { max: 10 });
}
