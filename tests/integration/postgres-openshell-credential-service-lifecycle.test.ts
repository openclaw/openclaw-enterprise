import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  SOURCE_ID_LABEL,
  openShellBearerProfile,
  openShellProviderName,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import type { OpenShellStoredProviderProfile } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { createAuthenticatedControllerRequest } from "../helpers/auth-session.ts";
import { createPostgresOpenShellCredentialService } from "../helpers/postgres-openshell-credential-service.ts";

function credentialEnvironment(profile: OpenShellStoredProviderProfile | undefined): string {
  const credentials = profile?.definition?.credentials;
  assert.ok(Array.isArray(credentials) && credentials.length === 1);
  const name: unknown = credentials[0]?.name;
  assert.equal(typeof name, "string");
  return name as string;
}

const options = {
  skip:
    process.env.OCC_TEST_OPENSHELL_CREDENTIAL_SERVICE_REAL === "1"
      ? false
      : "requires a disposable PostgreSQL database and loopback OpenShell Gateway",
  timeout: 120_000,
};

test(
  "OpenShell CredentialService keeps managed Source material in the native Gateway through update and deletion",
  options,
  async (t) => {
    const {
      app,
      inject,
      pool,
      state,
      namespaceId,
      workspace,
      workspaceId,
      client,
      verifier,
      owner,
      occSecretStorage,
    } = await createPostgresOpenShellCredentialService(t);

    const original = randomUUID();
    const deniedValue = randomUUID();
    // The Gateway limit counts encoded bytes. These values span the boundary without
    // approaching it in JavaScript string length.
    const replacement = "é".repeat(4096);
    const oversized = `${replacement}x`;
    const shortReplacement = "short-replacement-token";
    const defaultInputErrorMessage =
      "Static sources accept an approved provider_preset configuration. Supply one nonempty UTF-8 credential without NUL; its encoded value must fit the Secret storage limit.";
    const lineBreakErrorMessage =
      "Static credentials for this CredentialService must not contain carriage returns (CR) or line feeds (LF).";
    const base = `/namespaces/${namespaceId}/credential-sources`;
    const profilesBefore = await client.listProviderProfiles(workspace, t.signal);
    for (const [label, rejectedSecret, expectedMessage] of [
      ["Oversized OpenAI key", oversized, defaultInputErrorMessage],
      ["Trailing LF OpenAI key", `${original}\n`, lineBreakErrorMessage],
      ["Trailing CR OpenAI key", `${original}\r`, lineBreakErrorMessage],
    ]) {
      const rejectedCreate = await inject("POST", base, {
        name: label,
        type: "static",
        config: { provider_preset: "openai" },
        secret: rejectedSecret,
      });
      assert.equal(rejectedCreate.statusCode, 400, rejectedCreate.body);
      assert.equal(rejectedCreate.json().error.code, "INVALID_REQUEST");
      assert.equal(rejectedCreate.json().error.message, expectedMessage);
    }
    const profilesAfter = await client.listProviderProfiles(workspace, t.signal);
    assert.deepEqual(
      new Set(profilesAfter.map(({ id }) => id)),
      new Set(profilesBefore.map(({ id }) => id)),
      "Rejected enrollment must leave no native Provider profile.",
    );
    assert.deepEqual(await client.listProviders(workspace, t.signal), []);

    const created = await inject("POST", base, {
      name: "Isolated OpenAI key",
      type: "static",
      config: { provider_preset: "openai" },
      secret: original,
    });
    assert.equal(created.statusCode, 201, created.body);
    const source = created.json().data;
    const sourcePath = `${base}/${source.id}`;
    const sourceRef = { kind: "credential_source", id: source.id as string, namespaceId } as const;
    const stored = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, sourceRef.id),
    );
    assert.ok(
      stored?.ownerCapability === "credential_service" && stored.credentialServiceInstanceId,
    );
    const credentialServiceInstanceId = stored.credentialServiceInstanceId;
    const name = openShellProviderName(sourceRef.id);
    const provider = await client.getProvider(workspace, name, t.signal);
    assert.ok(provider?.id);
    assert.equal(provider.workspace, workspace);
    assert.equal(provider.profileWorkspace, workspace);
    const profile = await client.getProviderProfile(workspace, name, t.signal);
    const nativeEnvironment = credentialEnvironment(profile);
    assert.match(nativeEnvironment, /^OCE_SOURCE_[A-F0-9]+$/);
    assert.notEqual(nativeEnvironment, "OPENAI_API_KEY");
    const custody = await owner.resolveNativeProvider(
      { sourceRef, credentialServiceInstanceId },
      t.signal,
    );
    assert.deepEqual(
      { workspaceId: custody.workspaceId, providerId: custody.id },
      { workspaceId, providerId: provider.id },
    );
    assert.equal((await client.listProviders(workspace, t.signal)).length, 1);

    // The management identity can inspect the exact Provider but lacks material export authority.
    await assert.rejects(
      client.getProviderCredential(workspace, name, nativeEnvironment, t.signal),
      {
        grpcStatus: 7,
      },
    );
    await assert.rejects(
      owner.resolveCredential({ sourceRef, credentialServiceInstanceId }, t.signal),
      /requires operatorTls/,
    );
    // The test verifier has its own operator identity. The application has only management access.
    const readNativeValue = async () =>
      (await verifier.getProviderCredential(workspace, name, nativeEnvironment, t.signal)).value;
    assert.ok(
      (await readNativeValue()) === original,
      "The native Provider must contain the enrolled key.",
    );

    const account = { email: `b3-reader-${randomUUID()}@example.test`, password: randomUUID() };
    const createdAccount = await inject("POST", "/api/auth/accounts", {
      name: "Source reader",
      ...account,
    });
    assert.equal(createdAccount.statusCode, 201, createdAccount.body);
    const readerId: string = createdAccount.json().data.principalId;
    const role = await inject("POST", `/namespaces/${namespaceId}/iam/roles`, {
      name: "Exact Source reader",
      permissions: [{ action: "read", resourceKind: "credential_source" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const grant = await inject("POST", `/namespaces/${namespaceId}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: readerId,
      roleId: role.json().data.id,
      resourceKind: "credential_source",
      resourceId: sourceRef.id,
    });
    assert.equal(grant.statusCode, 201, grant.body);
    const requestAsReader = await createAuthenticatedControllerRequest(app, account);
    const read = await requestAsReader("GET", sourcePath);
    assert.equal(read.status, 200);
    assert.equal(read.data.id, sourceRef.id);
    assert.equal(read.data.type, "static");
    assert.equal(read.data.state, "ready");
    assert.equal(read.data.config.provider_preset, "openai");
    assert.ok(
      ["secret", "secrets", "ownerCapability", "backendRef"].every(
        (field) => !Object.hasOwn(read.data, field),
      ),
      "A reader receives public Source metadata without custody fields.",
    );
    const denied = await requestAsReader("PATCH", sourcePath, { secret: deniedValue });
    assert.equal(denied.status, 403);
    assert.ok(
      (await readNativeValue()) === original,
      "A denied update must leave native custody untouched.",
    );
    assert.equal(
      (await client.getProvider(workspace, name, t.signal))?.resourceVersion,
      provider.resourceVersion,
    );
    const denialAudit = await pool.query(
      `SELECT kind, outcome FROM occ.audit_events
       WHERE action = 'openclaw.credential_sources.update' AND resource_id = $1 AND actor_id = $2`,
      [sourceRef.id, readerId],
    );
    assert.deepEqual(denialAudit.rows, [{ kind: "authorization_denial", outcome: "denied" }]);

    for (const [rejectedSecret, expectedMessage] of [
      [oversized, defaultInputErrorMessage],
      [`${shortReplacement}\n`, lineBreakErrorMessage],
      [`${shortReplacement}\r`, lineBreakErrorMessage],
    ]) {
      const rejectedUpdate = await inject("PATCH", sourcePath, { secret: rejectedSecret });
      assert.equal(rejectedUpdate.statusCode, 400, rejectedUpdate.body);
      assert.equal(rejectedUpdate.json().error.code, "INVALID_REQUEST");
      assert.equal(rejectedUpdate.json().error.message, expectedMessage);
    }
    assert.equal(
      (await client.getProvider(workspace, name, t.signal))?.resourceVersion,
      provider.resourceVersion,
    );
    assert.ok(
      (await readNativeValue()) === original,
      "A rejected replacement must leave native custody untouched.",
    );

    const updated = await inject("PATCH", sourcePath, { secret: replacement });
    assert.equal(updated.statusCode, 200, updated.body);
    const updatedProvider = await client.getProvider(workspace, name, t.signal);
    assert.ok(updatedProvider);
    assert.equal(updatedProvider.id, provider.id);
    assert.notEqual(updatedProvider.resourceVersion, provider.resourceVersion);
    assert.ok(
      (await readNativeValue()) === replacement,
      "The same native Provider must contain the replacement.",
    );

    // A usable credential can only be read from the Gateway. PostgreSQL holds exact identity
    // metadata and the selected OCC Secret transport has accepted no material writes.
    const updatedSource = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, sourceRef.id),
    );
    assert.ok(updatedSource);
    assert.equal(updatedSource.ownerCapability, "credential_service");
    assert.equal(updatedSource.credentialServiceInstanceId, credentialServiceInstanceId);
    assert.deepEqual(updatedSource.backendRef, { workspace, workspaceId, providerId: provider.id });
    assert.equal(Object.hasOwn(updatedSource, "secrets"), false);
    const persistent = await pool.query(
      `SELECT to_jsonb(s) AS source,
              (SELECT jsonb_agg(details) FROM occ.audit_events WHERE resource_id = $2) AS audit
       FROM occ.credential_sources s WHERE namespace_id = $1 AND id = $2`,
      [namespaceId, sourceRef.id],
    );
    assert.equal(persistent.rowCount, 1);
    const observed = JSON.stringify([persistent.rows, read, denied, created.body, updated.body]);
    for (const value of [original, deniedValue, replacement]) {
      assert.ok(
        !observed.includes(value),
        "Source metadata, HTTP responses, and audit must omit material.",
      );
    }
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);
    assert.equal(occSecretStorage.secrets.size, 0);

    // Custody does not depend on an OpenAI preset or the consumer's projection. A PAT and an
    // unclassified static secret each get their own authoritative Provider and native alias.
    const environments = new Set([nativeEnvironment]);
    const template = await inject("POST", "/connection-templates", {
      namespaceId,
      displayName: "Static Plugin credential",
      mode: "static",
      destinations: [{ method: "GET", host: "api.example.test", port: 443, path: "/v1/**" }],
    });
    assert.equal(template.statusCode, 201, template.body);
    const templateId: string = template.json().data.id;
    for (const input of [
      { config: {} },
      { config: { provider_preset: "codex-pat" } },
      { connectionTemplateId: templateId },
    ]) {
      const material = randomUUID();
      const result = await inject("POST", base, {
        name: "Generic static credential",
        type: "static",
        ...input,
        secret: material,
      });
      assert.equal(result.statusCode, 201, result.body);
      const id: string = result.json().data.id;
      if ("connectionTemplateId" in input) {
        const readSource = await inject("GET", `${base}/${id}`);
        assert.equal(readSource.statusCode, 200, readSource.body);
        assert.equal(readSource.json().data.connectionTemplateId, templateId);
      }
      const nativeName = openShellProviderName(id);
      const nativeProfile = await client.getProviderProfile(workspace, nativeName, t.signal);
      const nativeAlias = credentialEnvironment(nativeProfile);
      assert.match(nativeAlias, /^OCE_SOURCE_[A-F0-9]+$/);
      assert.ok(
        !environments.has(nativeAlias),
        "Distinct Sources require distinct native aliases.",
      );
      environments.add(nativeAlias);
      assert.equal(
        (await verifier.getProviderCredential(workspace, nativeName, nativeAlias, t.signal)).value,
        material,
      );
      assert.equal((await inject("DELETE", `${base}/${id}`)).statusCode, 204);
      assert.equal(await client.getProvider(workspace, nativeName, t.signal), undefined);
    }
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);

    // Seed a Source created by the earlier preview: exact ownership is unchanged, but its
    // profile exported OPENAI_API_KEY directly. It must be withdrawable and deletable without
    // allowing that obsolete format to be used for new delivery or updates.
    const oldId = `cs_${randomUUID()}`;
    const oldRef = { kind: "credential_source", id: oldId, namespaceId } as const;
    const oldName = openShellProviderName(oldId);
    const labels = {
      [MANAGED_BY_LABEL]: MANAGED_BY,
      [SOURCE_ID_LABEL]: oldId,
      "openclaw.dev/namespace-id": namespaceId,
      "openclaw.dev/token-service": owner.id,
    };
    await client.importProviderProfile(
      workspace,
      openShellBearerProfile({
        id: oldName,
        displayName: "OpenClaw Enterprise static credential",
        environment: "OPENAI_API_KEY",
        annotations: labels,
      }),
      t.signal,
    );
    const oldProvider = await client.createProvider(
      {
        workspace,
        name: oldName,
        type: oldName,
        labels,
        credentials: { OPENAI_API_KEY: randomUUID() },
      },
      t.signal,
    );
    assert.ok(oldProvider.id);
    const oldProviderId = oldProvider.id;
    await state.transact(({ credentialSources }) =>
      credentialSources.createCredentialSource({
        id: oldId,
        namespaceId,
        name: "Earlier preview Source",
        type: "static",
        ownerCapability: "credential_service",
        credentialServiceInstanceId,
        state: "ready",
        config: { provider_preset: "openai" },
        backendRef: { workspaceId, providerId: oldProviderId },
        createdAt: new Date().toISOString(),
      }),
    );
    await assert.rejects(
      owner.resolveNativeProvider({ sourceRef: oldRef, credentialServiceInstanceId }, t.signal),
      /unsupported credential format/,
    );
    assert.equal(
      (
        await owner.resolveNativeProvider(
          { sourceRef: oldRef, credentialServiceInstanceId },
          t.signal,
          "withdrawal",
        )
      ).id,
      oldProviderId,
    );
    const oldDeleted = await inject("DELETE", `${base}/${oldId}`);
    assert.equal(oldDeleted.statusCode, 204, oldDeleted.body);
    assert.equal(await client.getProviderProfile(workspace, oldName, t.signal), undefined);

    const deleted = await inject("DELETE", sourcePath);
    assert.equal(deleted.statusCode, 204, deleted.body);
    assert.equal(await client.getProvider(workspace, name, t.signal), undefined);
    assert.equal(await client.getProviderProfile(workspace, name, t.signal), undefined);
    assert.equal(
      await state.read((view) =>
        view.credentialSources.findCredentialSource(namespaceId, sourceRef.id),
      ),
      undefined,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM occ.iam_access_bindings WHERE namespace_id = $1 AND resource_id = $2",
          [namespaceId, sourceRef.id],
        )
      ).rows[0].count,
      0,
    );
  },
);

test(
  "OpenShell retries static Source retirement after the Workspace disappears",
  options,
  async (t) => {
    const { inject, controller, principal, namespaceId, workspace, workspaceId, client } =
      await createPostgresOpenShellCredentialService(t);
    const original = await client.getWorkspace(workspace, t.signal);
    assert.ok(original);
    const base = `/namespaces/${namespaceId}/credential-sources`;
    const created = await inject("POST", base, {
      name: "Retiring static key",
      type: "static",
      config: {},
      secret: randomUUID(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const path = `${base}/${created.json().data.id}`;

    // Start termination, then lose the reply to the last Gateway write.
    await assert.rejects(client.deleteWorkspace(workspace, t.signal), { code: 9 });
    const remove = client.deleteProviderProfile.bind(client);
    const lost = t.mock.method(
      client,
      "deleteProviderProfile",
      async (...args: Parameters<typeof remove>) => {
        await remove(...args);
        throw new Error("Lost profile deletion response");
      },
    );
    const interrupted = await inject("DELETE", path);
    lost.mock.restore();
    assert.equal(interrupted.statusCode, 503, interrupted.body);
    await client.deleteWorkspace(workspace, t.signal);

    // Even matching labels cannot authorize cleanup in a replacement Workspace.
    const replacement = await client.createWorkspace(workspace, original.labels, t.signal);
    assert.notEqual(replacement.id, workspaceId);
    const refused = await inject("DELETE", path);
    assert.equal(refused.statusCode, 409, refused.body);
    await client.deleteWorkspace(workspace, t.signal);

    assert.equal(await client.getWorkspace(workspace, t.signal), undefined);
    const retried = await inject("DELETE", path);
    assert.equal(retried.statusCode, 204, retried.body);
    await controller.deleteNamespace(principal.id, namespaceId);
  },
);
