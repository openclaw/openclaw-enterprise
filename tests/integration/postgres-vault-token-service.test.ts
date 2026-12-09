import { DependencyUnavailableError } from "../../packages/occ/src/index.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { VaultSecretDriver } from "../../apps/controller/src/drivers/secret/vault.ts";
import { readTestVaultConfiguration } from "../helpers/vault-configuration.ts";
import { withIndependentComputeAbortSignal } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, testPool } from "../helpers/postgres-database.mjs";

const selected = process.env.OCC_TEST_VAULT_REAL === "1";

test(
  "Vault custody commits with Source and Client owners and refuses unacknowledged versions",
  {
    skip: !selected && "Select the real Vault lane with Kubernetes authentication and PostgreSQL.",
    timeout: 120_000,
  },
  async (t) => {
    assert.ok(
      databaseUrl &&
        process.env.OCC_TEST_VAULT_CONFIGURATION_FILE &&
        process.env.OCC_TEST_VAULT_ADMIN_TOKEN_FILE &&
        process.env.OCC_TEST_VAULT_MIGRATION_DATABASE_URL,
    );
    const configuration = await readTestVaultConfiguration(
      process.env.OCC_TEST_VAULT_CONFIGURATION_FILE,
    );
    const rootToken = (await readFile(process.env.OCC_TEST_VAULT_ADMIN_TOKEN_FILE, "utf8")).trim();
    const ca = configuration.caFile ? await readFile(configuration.caFile) : undefined;
    const admin = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<{
      current_version?: number;
      data?: Record<string, unknown>;
      versions?: Record<string, { destroyed: boolean }>;
      token_ttl?: number;
      keys?: string[];
    }> =>
      new Promise((resolve, reject) => {
        const req = request(
          `${configuration.origin}/v1/${path}`,
          {
            method,
            ca,
            signal: AbortSignal.timeout(10_000),
            headers: { "X-Vault-Token": rootToken, "Content-Type": "application/json" },
          },
          (res) => {
            let raw = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              raw += chunk;
            });
            res.on("error", reject);
            res.on("end", () => {
              if ((res.statusCode ?? 500) >= 300) {
                reject(new Error(`Vault administrative request failed: HTTP ${res.statusCode}`));
                return;
              }
              resolve(raw ? JSON.parse(raw).data : {});
            });
          },
        );
        req.on("error", () => reject(new Error("Vault administrative request failed.")));
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    const { controller, state, pool, inject, principal } = await createPostgresAgentApp(t, {
      label: "vault-custody",
      authSecret: "vault-custody-integration-session-secret",
    });
    const migrator = testPool(t, {
      connectionString: process.env.OCC_TEST_VAULT_MIGRATION_DATABASE_URL,
    });
    // Drop a real backend reply after Vault commits; no fake storage or CAS implementation.
    const tls = await createTlsMaterial(t);
    let refuseWrite = false;
    let loseWriteReply = false;
    const proxy = createServer({ key: tls.key, cert: tls.cert }, async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) {
        chunks.push(Buffer.from(chunk));
      }
      const write = incoming.method === "POST" && incoming.url?.includes("/data/");
      if (refuseWrite && write) {
        refuseWrite = false;
        outgoing.writeHead(400).end();
        return;
      }
      const dropped = loseWriteReply && write;
      if (dropped) {
        loseWriteReply = false;
      }
      const forwarded = request(
        new URL(incoming.url!, configuration.origin),
        {
          method: incoming.method,
          ca,
          headers: { ...incoming.headers, host: new URL(configuration.origin).host },
        },
        (response) => {
          const body: Buffer[] = [];
          response.on("data", (chunk: Buffer) => body.push(chunk));
          response.on("end", () => {
            if (dropped) {
              outgoing.destroy();
              return;
            }
            outgoing.writeHead(response.statusCode!, response.headers);
            outgoing.end(Buffer.concat(body));
          });
          response.on("error", () => outgoing.destroy());
        },
      );
      forwarded.on("error", () => outgoing.destroy());
      forwarded.end(Buffer.concat(chunks));
    });
    const custodyConfiguration = {
      ...configuration,
      origin: await listen(t, proxy),
      caFile: tls.certFile,
    };
    const secretDriver = new VaultSecretDriver(custodyConfiguration);
    await secretDriver.initialize(state);
    const store = secretDriver;
    const role = await admin(
      "GET",
      `auth/${configuration.authentication.mount}/role/${configuration.authentication.role}`,
    );
    assert.ok(
      role.token_ttl && role.token_ttl <= 10,
      "The test requires a token TTL of at most ten seconds.",
    );
    const marker = {
      installationId: controller.installation.id,
      id: `token-service-store-identity:${secretDriver.id}`,
    };
    try {
      await store.create(marker, randomUUID());
    } catch {
      /* Concurrent or repeated startup reads the winner. */
    }
    const identity = await store.withValue(marker, async (value) => value);
    const instanceId = await controller.activateTokenServiceInstance("occ", identity);
    const departingWaiter = new AbortController();
    const rotatedAccessToken = randomUUID();
    const owner = new OCCTokenServiceDriver(
      "occ",
      controller.installation.id,
      store,
      instanceId,
      state,
      undefined,
      new OAuthAccountTokens(
        state,
        store,
        controller.resolveConnectionClient.bind(controller),
        async ({ grant, attempt }) => {
          await attempt.claim();
          attempt.sending();
          // Simulate an issuer that rotates the grant just as the initiating waiter departs.
          departingWaiter.abort();
          return {
            accessToken: rotatedAccessToken,
            refreshToken: randomUUID(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            grantedScopes: grant.grantedScopes,
          };
        },
        undefined,
        "api",
        false,
        undefined,
        withIndependentComputeAbortSignal,
      ),
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);
    const createdNamespace = await inject("POST", "/namespaces", { name: `Vault ${randomUUID()}` });
    assert.equal(createdNamespace.statusCode, 201);
    const namespaceId = createdNamespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}/credential-sources`;
    const material = randomUUID();
    const created = await inject("POST", base, {
      name: "Vault Source",
      type: "static",
      secret: material,
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.ok(!created.body.includes(material));
    const source = created.json().data;
    const ref = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        source.id,
      ]),
    };
    const ownerKey = createHash("sha256")
      .update(JSON.stringify([ref.installationId, ref.id]))
      .digest("hex");
    const path = `${configuration.prefix}/${ownerKey}`;
    const resolve = () =>
      owner.resolveCredential(
        { sourceRef: source.ref, tokenServiceInstanceId: instanceId },
        AbortSignal.timeout(10_000),
      );
    assert.ok((await resolve()).credential === material);
    const receipt = async () =>
      (
        await pool.query(
          "SELECT created_at,version FROM occ.private_secret_receipts WHERE owner_id=$1",
          [ownerKey],
        )
      ).rows[0];
    assert.equal((await receipt()).version, 1);

    // A backend refusal must not look like an expected-value mismatch to a refresh caller.
    const original = await store.withValue(ref, async (value) => value);
    refuseWrite = true;
    await assert.rejects(
      () => store.compareAndSwap(ref, original, randomUUID()),
      DependencyUnavailableError,
    );
    assert.equal((await receipt()).version, 1);

    // OCC writers serialize on the receipt. Only the first still sees the expected value.
    const replacements = [
      JSON.stringify({ version: randomUUID(), credential: "one" }),
      JSON.stringify({ version: randomUUID(), credential: "two" }),
    ];
    const raced = await Promise.all(
      replacements.map((value) => store.compareAndSwap(ref, original, value)),
    );
    assert.equal(raced.filter(Boolean).length, 1);
    assert.equal(raced.filter((value) => !value).length, 1);
    assert.equal((await receipt()).version, 2);
    // Restore through the supported API; no backend version is adopted to recover the losing CAS.
    const updated = await inject("PATCH", `${base}/${source.id}`, { secret: material });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.ok((await resolve()).credential === material);

    // A real PostgreSQL constraint aborts the owner transaction after Vault accepts the write.
    await migrator.query(
      "ALTER TABLE occ.private_secret_receipts ADD CONSTRAINT vault_refuse_receipt CHECK (version < 4) NOT VALID",
    );
    try {
      const failed = await inject("PATCH", `${base}/${source.id}`, { secret: randomUUID() });
      assert.ok(failed.statusCode >= 400, failed.body);
    } finally {
      await migrator.query(
        "ALTER TABLE occ.private_secret_receipts DROP CONSTRAINT vault_refuse_receipt",
      );
    }
    assert.equal((await receipt()).version, 3);
    assert.equal(
      (await admin("GET", `${configuration.mount}/metadata/${path}`)).current_version,
      4,
    );
    await assert.rejects(resolve, DependencyUnavailableError);
    await assert.rejects(() => store.update(ref, material), DependencyUnavailableError);

    // Independently observed administrative evidence permits this exact receipt repair.
    // This simulates the documented fenced operator action, never automatic adoption.
    await migrator.query("UPDATE occ.private_secret_receipts SET version=4 WHERE owner_id=$1", [
      ownerKey,
    ]);
    // Fail the real Source retirement transaction after Vault accepts its tombstone.
    // The static owner must issue only one backend retirement write, so the retry can
    // confirm that exact next version without adopting unrelated material.
    await migrator.query(
      "ALTER TABLE occ.private_secret_receipts ADD CONSTRAINT vault_refuse_retirement CHECK (version < 5) NOT VALID",
    );
    try {
      const failed = await inject("DELETE", `${base}/${source.id}`);
      assert.ok(failed.statusCode >= 400, failed.body);
    } finally {
      await migrator.query(
        "ALTER TABLE occ.private_secret_receipts DROP CONSTRAINT vault_refuse_retirement",
      );
    }
    assert.equal((await receipt()).version, 4);
    const retired = await admin("GET", `${configuration.mount}/data/${path}`);
    assert.equal(retired.data?.retired, true);
    assert.equal(retired.data?.value, undefined);
    const metadataBeforeRetry = await admin("GET", `${configuration.mount}/metadata/${path}`);
    assert.equal(metadataBeforeRetry.current_version, 5);
    const retried = await inject("DELETE", `${base}/${source.id}`);
    assert.equal(retried.statusCode, 204, retried.body);
    assert.equal((await receipt()).version, 5);
    await assert.rejects(
      () => store.withValue(ref, async () => undefined),
      DependencyUnavailableError,
    );
    const metadata = await admin("GET", `${configuration.mount}/metadata/${path}`);
    assert.equal(metadata.current_version, 5);
    assert.ok(
      Object.entries(metadata.versions ?? {}).every(
        ([version, value]) => Number(version) === 5 || (value as { destroyed: boolean }).destroyed,
      ),
    );

    // A lost create response leaves an unregistered record. Only the test administrator
    // removes it after proving that neither an owner row nor a receipt committed.
    const beforeKeys = new Set(
      (await admin("LIST", `${configuration.mount}/metadata/${configuration.prefix}`)).keys,
    );
    loseWriteReply = true;
    const lostCreate = await inject("POST", base, {
      name: "Lost create",
      type: "static",
      secret: randomUUID(),
    });
    assert.ok(lostCreate.statusCode >= 400);
    const afterKeys =
      (await admin("LIST", `${configuration.mount}/metadata/${configuration.prefix}`)).keys ?? [];
    const orphanKeys = afterKeys.filter((key) => !beforeKeys.has(key));
    assert.equal(orphanKeys.length, 1);
    const orphan = orphanKeys[0]!;
    const orphanValue = await admin(
      "GET",
      `${configuration.mount}/data/${configuration.prefix}/${orphan}`,
    );
    const orphanOwner = orphanValue.data?.owner as { id: string };
    const orphanSourceId = JSON.parse(orphanOwner.id)[4];
    assert.equal(
      (await pool.query("SELECT id FROM occ.credential_sources WHERE id=$1", [orphanSourceId]))
        .rowCount,
      0,
    );
    assert.equal(
      (
        await pool.query("SELECT owner_id FROM occ.private_secret_receipts WHERE owner_id=$1", [
          orphan,
        ])
      ).rowCount,
      0,
    );
    await admin("DELETE", `${configuration.mount}/metadata/${configuration.prefix}/${orphan}`);

    const retrySource = await inject("POST", base, {
      name: "Lost retirement",
      type: "static",
      secret: randomUUID(),
    });
    assert.equal(retrySource.statusCode, 201);
    const retryPath = `${base}/${retrySource.json().data.id}`;
    loseWriteReply = true;
    assert.ok((await inject("DELETE", retryPath)).statusCode >= 400);
    assert.equal((await inject("DELETE", retryPath)).statusCode, 204);

    // Retention drift and untrusted TLS fail closed before accepting new custody.
    await admin("POST", `${configuration.mount}/config`, {
      max_versions: 2,
      cas_required: true,
      delete_version_after: "0s",
    });
    try {
      assert.ok(
        (
          await inject("POST", base, {
            name: "Refused retention",
            type: "static",
            secret: randomUUID(),
          })
        ).statusCode >= 400,
      );
    } finally {
      await admin("POST", `${configuration.mount}/config`, {
        max_versions: 1,
        cas_required: true,
        delete_version_after: "0s",
      });
    }
    const { caFile: _privateCA, ...untrusted } = custodyConfiguration;
    // Secret Driver setup must fail closed before any TokenService selection or installation.
    const untrustedDriver = new VaultSecretDriver(untrusted);
    await assert.rejects(() => untrustedDriver.initialize(state), DependencyUnavailableError);

    const substituted = await inject("POST", base, {
      name: "Ownership substitution",
      type: "static",
      secret: randomUUID(),
    });
    assert.equal(substituted.statusCode, 201);
    const substitutedSource = substituted.json().data;
    const substitutedRef = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        substitutedSource.id,
      ]),
    };
    const substitutedKey = createHash("sha256")
      .update(JSON.stringify([substitutedRef.installationId, substitutedRef.id]))
      .digest("hex");
    loseWriteReply = true;
    assert.ok(
      (await inject("PATCH", `${base}/${substitutedSource.id}`, { secret: randomUUID() }))
        .statusCode >= 400,
    );
    await assert.rejects(
      () => store.withValue(substitutedRef, async () => undefined),
      DependencyUnavailableError,
    );
    const mismatched = await admin(
      "GET",
      `${configuration.mount}/data/${configuration.prefix}/${substitutedKey}`,
    );
    assert.deepEqual(mismatched.data?.owner, substitutedRef);
    // An out-of-band writer cannot make another owner's material usable, even if SQL
    // acknowledges that version. Keep the corrupt record for fixture disposal.
    await admin("POST", `${configuration.mount}/data/${configuration.prefix}/${substitutedKey}`, {
      options: { cas: 2 },
      data: { owner: { ...substitutedRef, id: "other-owner" }, value: "substituted" },
    });
    await migrator.query("UPDATE occ.private_secret_receipts SET version=3 WHERE owner_id=$1", [
      substitutedKey,
    ]);
    await assert.rejects(
      () => store.withValue(substitutedRef, async () => undefined),
      DependencyUnavailableError,
    );
    await assert.rejects(() => store.delete(substitutedRef), DependencyUnavailableError);
    const deniedStore = new VaultSecretDriver({
      ...custodyConfiguration,
      prefix: "outside-policy",
    });
    await deniedStore.initialize(state);
    await assert.rejects(
      () => deniedStore.withValue(ref, async () => undefined),
      DependencyUnavailableError,
    );

    const clientSecret = randomUUID();
    const issuer = "https://issuer.example.test";
    const client = await inject("POST", "/credential-clients", {
      kind: "oauth2",
      namespaceId,
      displayName: "Vault OAuth Client",
      issuer,
      clientId: "vault-client",
      allowedTokenUrls: [`${issuer}/token`],
      tokenEndpointAuthMethod: "client_secret_basic",
      clientSecret,
    });
    assert.equal(client.statusCode, 201, client.body);
    assert.ok(!client.body.includes(clientSecret));
    const clientId = client.json().data.id;
    assert.equal((await inject("DELETE", `/credential-clients/${clientId}`)).statusCode, 204);
    // Client deletion schedules cleanup. Make it due and verify that custody retirement completes.
    await pool.query("UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1", [clientId]);
    await controller.cleanupCredentialClients();
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.oauth_clients WHERE id=$1", [clientId])).rowCount,
      0,
    );

    // The real post-exchange caller commits OAuth grant custody and Source state together.
    const accessToken = randomUUID();
    const oauth = await owner.createSource(
      {
        type: "oauth2-refresh-token",
        namespaceId,
        name: "Vault OAuth",
        consent: {
          kind: "builtin_codex",
          ownerPrincipalId: principal.id,
          account: { accountId: "vault-test", planType: "plus", isFedramp: false },
        },
        grant: {
          accessToken,
          refreshToken: randomUUID(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          requestedScopes: ["openid"],
          grantedScopes: ["openid"],
        },
      },
      AbortSignal.timeout(10_000),
    );
    assert.ok(
      (
        await owner.resolveCredential(
          {
            sourceRef: { kind: "credential_source", namespaceId, id: oauth.id },
            tokenServiceInstanceId: instanceId,
          },
          AbortSignal.timeout(10_000),
        )
      ).credential === accessToken,
    );

    // Vault must publish the rotated grant even after the initiating request is cancelled.
    await owner.forceRefresh(
      {
        sourceRef: { kind: "credential_source", namespaceId, id: oauth.id },
        tokenServiceInstanceId: instanceId,
      },
      departingWaiter.signal,
    );
    assert.equal(departingWaiter.signal.aborted, true);
    assert.equal(
      (
        await owner.resolveCredential(
          {
            sourceRef: { kind: "credential_source", namespaceId, id: oauth.id },
            tokenServiceInstanceId: instanceId,
          },
          AbortSignal.timeout(10_000),
        )
      ).credential,
      rotatedAccessToken,
    );

    // The selected auth role has a short TTL; subsequent reads must log in again.
    await delay(11_000);
    assert.ok(
      (
        await owner.resolveCredential(
          {
            sourceRef: { kind: "credential_source", namespaceId, id: oauth.id },
            tokenServiceInstanceId: instanceId,
          },
          AbortSignal.timeout(10_000),
        )
      ).credential === rotatedAccessToken,
    );
    const audit = await pool.query(
      "SELECT to_jsonb(a)::text AS event FROM occ.audit_events a WHERE namespace_id=$1",
      [namespaceId],
    );
    assert.ok(audit.rows.length > 0);
    assert.ok(
      !JSON.stringify(audit.rows).includes(material) &&
        !JSON.stringify(audit.rows).includes(clientSecret) &&
        !JSON.stringify(audit.rows).includes(accessToken),
    );
  },
);
