import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import {
  GrpcOpenShellGatewayClient,
  type OpenShellWorkspaceSecret,
} from "../../apps/controller/src/drivers/sandbox/openshell-gateway-client.ts";
import { createPostgresOpenShellTokenService } from "../helpers/postgres-openshell-token-service.ts";

const options = {
  skip:
    process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_REAL === "1"
      ? false
      : "requires disposable PostgreSQL and a loopback OpenShell Gateway",
  timeout: 120_000,
};

function registration(namespaceId: string) {
  return {
    kind: "oauth2" as const,
    namespaceId,
    displayName: "Manual OAuth Client",
    issuer: "https://identity.example.test",
    clientId: randomUUID(),
    tokenEndpointAuthMethod: "client_secret_basic" as const,
    allowedTokenUrls: ["https://tokens.example.test/two", "https://tokens.example.test/one"],
    clientSecret: randomUUID(),
  };
}

test(
  "OpenShell Client administration does not offer consent without grant renewal",
  options,
  async (t) => {
    const { inject, controller, namespaceId } = await createPostgresOpenShellTokenService(t, {
      operatorTls: true,
      publicOrigin: "https://console.example.test",
    });
    const input = registration(namespaceId);
    const client = await inject("POST", "/credential-clients", input);
    assert.equal(client.statusCode, 201, client.body);
    const oauthClientId = client.json().data.id;
    const template = await inject("POST", "/connection-templates", {
      mode: "manual",
      namespaceId,
      displayName: "Matching OAuth Template",
      issuer: input.issuer,
      authorizationUrl: input.issuer + "/authorize",
      tokenUrl: input.allowedTokenUrls[0],
      scopes: ["read"],
      destinations: [{ host: "api.example.test", path: "/resource" }],
    });
    assert.equal(template.statusCode, 201, template.body);
    const connectionTemplateId = template.json().data.id;
    const path = `/namespaces/${namespaceId}/connections`;
    const choices = await inject(
      "GET",
      path + "/oauth-clients?connectionTemplateId=" + connectionTemplateId,
    );
    assert.equal(choices.statusCode, 200, choices.body);
    assert.deepEqual(choices.json().data, []);
    const direct = await inject("POST", path, { connectionTemplateId, oauthClientId });
    assert.equal(direct.statusCode, 409, direct.body);
    assert.match(direct.body, /selected TokenService cannot renew OAuth grants/);
    const unknown = await inject("POST", path, {
      connectionTemplateId,
      oauthClientId: `ccr_${randomUUID()}`,
    });
    assert.equal(unknown.statusCode, 409, unknown.body);
    assert.match(unknown.body, /correct the connection template/);
    // A pending consent would block Client removal.
    assert.equal((await inject("DELETE", "/credential-clients/" + oauthClientId)).statusCode, 204);
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
    assert.equal(
      (await inject("DELETE", "/connection-templates/" + connectionTemplateId)).statusCode,
      204,
    );
  },
);

test(
  "OpenShell preserves a Client's endpoint list and refuses a same-name replacement",
  options,
  async (t) => {
    const {
      inject,
      controller,
      state,
      pool,
      namespaceId,
      workspace,
      workspaceId,
      client,
      verifier,
      backend,
    } = await createPostgresOpenShellTokenService(t, { operatorTls: true });
    assert.ok(client instanceof GrpcOpenShellGatewayClient && verifier.revealSecret);
    const input = registration(namespaceId);
    const created = t.mock.method(client, "createSecret");
    // Reject a list that would change at the Gateway before either store has a write to recover.
    for (const urls of [
      ["https://tokens.example.test/token?tenant=a"],
      Array.from({ length: 17 }, (_, i) => "https://tokens.example.test/" + i),
    ]) {
      const rejected = await inject("POST", "/credential-clients", {
        ...input,
        allowedTokenUrls: urls,
      });
      assert.equal(rejected.statusCode, 400, rejected.body);
      assert.match(rejected.body, /canonical HTTPS token URLs/);
      assert.ok(!rejected.body.includes(input.clientSecret));
      assert.equal(created.mock.callCount(), 0);
      assert.equal(
        (await pool.query("SELECT id FROM occ.oauth_clients WHERE client_id=$1", [input.clientId]))
          .rowCount,
        0,
      );
    }
    const oversized = await inject("POST", "/credential-clients", {
      ...input,
      clientSecret: input.clientSecret + "界".repeat(2731),
    });
    assert.equal(oversized.statusCode, 400, oversized.body);
    assert.match(oversized.body, /8,192 UTF-8 bytes/);
    assert.ok(!oversized.body.includes(input.clientSecret));

    // Lose a read after reservation commit but before the first write. The
    // request can release the reservation and immediately retry this Client.
    const read = client.getWorkspace.bind(client);
    let interrupted = false;
    const outage = t.mock.method(
      client,
      "getWorkspace",
      async (...args: Parameters<typeof read>) => {
        if (args[0] === workspace) {
          const row = await pool.query("SELECT id FROM occ.oauth_clients WHERE client_id=$1", [
            input.clientId,
          ]);
          if (row.rowCount === 1) {
            interrupted = true;
            throw new Error("Connection lost while rechecking the Workspace");
          }
        }
        return read(...args);
      },
    );
    const unavailable = await inject("POST", "/credential-clients", input);
    outage.mock.restore();
    assert.equal(interrupted, true);
    assert.equal(unavailable.statusCode, 503, unavailable.body);
    assert.equal(created.mock.callCount(), 0);

    const published = await inject("POST", "/credential-clients", input);
    assert.equal(published.statusCode, 201, published.body);
    assert.equal(created.mock.callCount(), 1);
    const original = await created.mock.calls[0]!.result!;
    created.mock.restore();
    assert.deepEqual(original.allowedEndpoints, [...input.allowedTokenUrls].sort());
    const metadata = published.json().data;
    const id: string = metadata.id;
    const path = `/credential-clients/${id}`;
    const saved = await state.read(({ credentialClients }) => credentialClients.find(id));
    assert.deepEqual(saved?.backendRef, { workspaceId, secretId: original.id });
    assert.ok(
      !published.body.includes(original.id) && !published.body.includes(input.clientSecret),
    );
    // The Gateway limits encoded bytes. A rejected rotation must preserve the previous value.
    const replacement = "界".repeat(2730) + "ab"; // Exactly 8,192 UTF-8 bytes.
    const tooLarge = await inject("POST", path + "/rotate", {
      kind: "oauth2",
      clientSecret: replacement + "c",
    });
    assert.equal(tooLarge.statusCode, 400);
    assert.match(tooLarge.body, /8,192 UTF-8 bytes/);
    assert.ok(!tooLarge.body.includes("界"));
    assert.ok(
      (await verifier.revealSecret(workspace, original.name, t.signal)) === input.clientSecret,
    );

    const rotated = await inject("POST", path + "/rotate", {
      kind: "oauth2",
      clientSecret: replacement,
    });
    assert.equal(rotated.statusCode, 200, rotated.body);
    const next = await client.getSecret(workspace, original.name, t.signal);
    assert.equal(next?.id, original.id);
    assert.deepEqual(next.allowedEndpoints, original.allowedEndpoints);
    assert.equal(
      await controller.withOAuthClientSecret(metadata, async (value) => value === replacement),
      true,
    );

    // Membership can change after registration. A newly listed member blocks rotation.
    const membership = t.mock.method(client, "hasNoWorkspaceMembers", async () => false);
    const refused = await inject("POST", path + "/rotate", {
      kind: "oauth2",
      clientSecret: randomUUID(),
    });
    membership.mock.restore();
    assert.equal(refused.statusCode, 409, refused.body);
    assert.ok((await verifier.revealSecret(workspace, original.name, t.signal)) === replacement);

    // An out-of-band operator violates exclusive ownership between completed requests. Matching
    // names, labels and destinations must still never authorize use or cleanup of its new Secret.
    await client.deleteSecret(workspace, original.name, t.signal);
    const foreignValue = randomUUID();
    const foreign = await client.createSecret(
      workspace,
      original.name,
      foreignValue,
      original.allowedEndpoints,
      original.labels,
      t.signal,
    );
    assert.notEqual(foreign.id, original.id);
    const operator = backend.client.credentialClientForNamespace(workspace);
    assert.ok(operator instanceof GrpcOpenShellGatewayClient);
    const reveal = t.mock.method(operator, "revealSecret");
    await assert.rejects(
      controller.withOAuthClientSecret(metadata, async () => true),
      /cannot complete this source operation/,
    );
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(
      (await inject("POST", path + "/rotate", { kind: "oauth2", clientSecret: randomUUID() }))
        .statusCode,
      409,
    );
    assert.equal((await inject("DELETE", path)).statusCode, 204);
    assert.deepEqual(await controller.cleanupCredentialClients(), [
      { credentialClientId: id, namespaceId, reasonCode: "ownership_conflict" },
    ]);
    assert.ok((await verifier.revealSecret(workspace, original.name, t.signal)) === foreignValue);

    // The fixture owns the replacement. Once it removes that object, the original
    // published receipt can finish retirement on confirmed absence.
    await client.deleteSecret(workspace, foreign.name, t.signal);
    await pool.query("UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1", [id]);
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
  },
);

test(
  "OpenShell retires a Client during Workspace deletion and finishes after a lost reply",
  options,
  async (t) => {
    const { inject, controller, principal, pool, namespaceId, workspace, client } =
      await createPostgresOpenShellTokenService(t, { operatorTls: true });
    assert.ok(client instanceof GrpcOpenShellGatewayClient);
    const registered = await inject("POST", "/credential-clients", registration(namespaceId));
    assert.equal(registered.statusCode, 201, registered.body);
    const id: string = registered.json().data.id;
    const path = "/credential-clients/" + id;

    // OpenShell marks the Workspace terminating before it reports the remaining Secret.
    await assert.rejects(client.deleteWorkspace(workspace, t.signal), { code: 9 });
    const rotation = await inject("POST", path + "/rotate", {
      kind: "oauth2",
      clientSecret: randomUUID(),
    });
    assert.equal(rotation.statusCode, 409);
    assert.equal((await inject("DELETE", path)).statusCode, 204);

    // Lose the reply after the real delete. The Workspace can disappear before the Worker retries.
    const remove = client.deleteSecret.bind(client);
    const lost = t.mock.method(
      client,
      "deleteSecret",
      async (...args: Parameters<typeof remove>) => {
        await remove(...args);
        throw new Error("Lost Secret deletion response");
      },
    );
    assert.deepEqual(await controller.cleanupCredentialClients(), [
      { credentialClientId: id, namespaceId, reasonCode: "store_unavailable" },
    ]);
    lost.mock.restore();
    await client.deleteWorkspace(workspace, t.signal);
    assert.equal(await client.getWorkspace(workspace, t.signal), undefined);

    await pool.query("UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1", [id]);
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
    await controller.deleteNamespace(principal.id, namespaceId);
  },
);

test(
  "OpenShell recovers lost Client writes and waits for the original Workspace on uncertain teardown",
  options,
  async (t) => {
    const { inject, controller, principal, pool, namespaceId, workspace, client } =
      await createPostgresOpenShellTokenService(t, { operatorTls: true });
    assert.ok(client instanceof GrpcOpenShellGatewayClient);
    const input = registration(namespaceId);
    const create = client.createSecret.bind(client);
    // Cancel before the real transport can dispatch the RPC. Only this side of
    // the dispatch boundary can safely release the reservation immediately.
    const cancelled = t.mock.method(
      client,
      "createSecret",
      (...args: Parameters<typeof create>) => {
        const [target, name, value, endpoints, labels] = args;
        return create(target, name, value, endpoints, labels, AbortSignal.abort());
      },
    );
    const unsent = await inject("POST", "/credential-clients", input);
    cancelled.mock.restore();
    assert.equal(unsent.statusCode, 503, unsent.body);
    assert.equal(
      (await pool.query("SELECT id FROM occ.oauth_clients WHERE client_id=$1", [input.clientId]))
        .rowCount,
      0,
    );

    let original: OpenShellWorkspaceSecret | undefined;
    const dropped = t.mock.method(
      client,
      "createSecret",
      async (...args: Parameters<typeof create>) => {
        original = await create(...args);
        throw new Error("Connection lost after the Gateway write");
      },
    );
    const rejected = await inject("POST", "/credential-clients", input);
    dropped.mock.restore();
    assert.equal(rejected.statusCode, 503);
    assert.ok(original);
    const due = async () =>
      pool.query(
        "UPDATE occ.oauth_clients SET cleanup_after=now() WHERE client_id=$1 AND cleanup_after IS NOT NULL RETURNING id",
        [input.clientId],
      );
    const orphan = (await due()).rows[0].id;
    const remove = client.deleteSecret.bind(client);
    const interrupted = t.mock.method(
      client,
      "deleteSecret",
      async (...args: Parameters<typeof remove>) => {
        await remove(...args);
        throw new Error("Connection lost after deleting the orphan");
      },
    );
    assert.deepEqual(await controller.cleanupCredentialClients(), [
      { credentialClientId: orphan, namespaceId, reasonCode: "store_unavailable" },
    ]);
    interrupted.mock.restore();
    assert.equal(await client.getSecret(workspace, original.name, t.signal), undefined);
    // Even an exact copy of all names and labels cannot inherit the deleted identity.
    const replacement = await create(
      workspace,
      original.name,
      randomUUID(),
      original.allowedEndpoints,
      original.labels,
      t.signal,
    );
    await due();
    assert.deepEqual(await controller.cleanupCredentialClients(), [
      { credentialClientId: orphan, namespaceId, reasonCode: "ownership_conflict" },
    ]);
    assert.equal((await client.getSecret(workspace, original.name, t.signal))?.id, replacement.id);
    await remove(workspace, original.name, t.signal);
    await due();
    assert.deepEqual(await controller.cleanupCredentialClients(), []);
    const retry = await inject("POST", "/credential-clients", input);
    assert.equal(retry.statusCode, 201, retry.body);
    assert.equal(
      (await inject("DELETE", "/credential-clients/" + retry.json().data.id)).statusCode,
      204,
    );
    assert.deepEqual(await controller.cleanupCredentialClients(), []);

    // Hold the actual write past the original call and first sweep. Absence alone cannot
    // release its reservation. Namespace teardown must claim the reservation even before retry.
    const delayed = Promise.withResolvers<Parameters<typeof create>>();
    const lost = t.mock.method(
      client,
      "createSecret",
      async (...args: Parameters<typeof create>) => {
        delayed.resolve(args);
        throw new Error("Connection lost with a write outstanding");
      },
    );
    assert.equal((await inject("POST", "/credential-clients", input)).statusCode, 503);
    lost.mock.restore();
    const id = (await due()).rows[0].id;
    assert.deepEqual(await controller.cleanupCredentialClients(), [
      { credentialClientId: id, namespaceId, reasonCode: "unconfirmed" },
    ]);
    const args = await delayed.promise;
    const late = await create(args[0], args[1], args[2], args[3], args[4], t.signal);
    await controller.deleteNamespace(principal.id, namespaceId);
    await assert.rejects(client.deleteWorkspace(workspace, t.signal), { code: 9 });
    const phase = (await client.getWorkspace(workspace, t.signal))?.phase;
    assert.ok(phase === "WORKSPACE_PHASE_TERMINATING" || phase === 2);
    // The fixture stands in for Sandbox Namespace provisioning and teardown only. The real
    // Workspace is still present, so the Worker must stop before Compute and retain the handoff.
    assert.equal(
      (await controller.handleNamespaceLifecycle(principal.id, namespaceId, "deleted"))?.status,
      "deleting",
    );
    assert.equal(await client.getSecret(workspace, late.name, t.signal), undefined);
    assert.equal(
      (await pool.query("SELECT id FROM occ.oauth_clients WHERE id=$1", [id])).rowCount,
      1,
    );
    await client.deleteWorkspace(workspace, t.signal);
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "deleted");
    assert.equal(
      (await pool.query("SELECT id FROM occ.oauth_clients WHERE id=$1", [id])).rowCount,
      0,
    );
  },
);
