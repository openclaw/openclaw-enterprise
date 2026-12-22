import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { postgresConnectionTemplates } from "../../packages/occ/src/state/postgres-connection-templates.ts";
import { assertRetiredOAuthGrantRequiresConsent } from "./retired-oauth-grant.ts";

async function seedOAuthConsent(app: Client) {
  const installationId = "ins_" + randomUUID();
  const namespaceId = "ns_" + randomUUID();
  const actorId = "usr_" + randomUUID();
  const instanceId = randomUUID();
  const clientId = "ccr_" + randomUUID();
  await app.query(
    "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'OAuth fixture',now())",
    [installationId],
  );
  await app.query(
    "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,'OAuth fixture','ready',now())",
    [namespaceId],
  );
  await app.query(
    "INSERT INTO occ.iam_identities(id,kind,issuer,subject) VALUES($1,'principal','migration-fixture',$1)",
    [actorId],
  );
  await app.query(
    `INSERT INTO occ.token_service_instances(installation_id,id,driver_id,store_identity)
     VALUES($1,$2,'occ-token-service','fixture-store')`,
    [installationId, instanceId],
  );
  // Even discovery that advertised issuer support cannot opt an old grant into a callback.
  const { template_id: templateId, issuer } = (
    await app.query<{ template_id: string; issuer: string }>(
      `INSERT INTO occ.oauth_connection_template_versions
         (template_id,version,issuer,mode,authorization_url,token_url,scopes,authorization_parameters,
          destinations,issuer_verification,observed_metadata,created_at)
       SELECT template_id,2,issuer,'mcp_discovery',authorization_url,token_url,scopes,authorization_parameters,
         '[{"host":"mcp.example.test","port":443,"path":"/mcp"}]',
         '{"tokenEndpointAuthMethods":["none"]}',
         jsonb_build_object('serverUrl','https://mcp.example.test/mcp','resource','https://mcp.example.test/mcp',
           'issuers',jsonb_build_array(issuer),'issuer',issuer,'authorizationUrl',authorization_url,'tokenUrl',token_url,
           'requestedScopes','[]'::jsonb,'tokenEndpointAuthMethods','["none"]'::jsonb,
           'authorizationResponseIssParameterSupported',true),now()
       FROM occ.oauth_connection_template_versions WHERE issuer='https://accounts.google.com' AND version=1
       RETURNING template_id,issuer`,
    )
  ).rows[0]!;
  await app.query("UPDATE occ.connection_templates SET current_version=2 WHERE id=$1", [
    templateId,
  ]);
  await app.query(
    `INSERT INTO occ.oauth_clients(id,kind,display_name,issuer,client_id,token_endpoint_auth_method,created_at)
     VALUES($1,'oauth2','Public',$2,'public','none',now())`,
    [clientId, issuer],
  );
  const state = createHash("sha256").update(randomUUID()).digest("hex");
  await app.query(
    `INSERT INTO occ.authentication_states(id,kind,namespace_id,actor_id,expires_at,created_at,
         connection_template_id,connection_template_version,oauth_client_id,binding)
     VALUES($1,'oauth_connection',$2,$3,now()+interval '10 minutes',now(),$4,2,$5,$6::jsonb)`,
    [
      state,
      namespaceId,
      actorId,
      templateId,
      clientId,
      JSON.stringify({
        pkceVerifier: randomUUID(),
        selectedScopes: [],
        issuerRequired: true,
        sessionId: randomUUID(),
        redirectUri: "https://occ.test/oauth/callback",
      }),
    ],
  );
  return { installationId, namespaceId, actorId, instanceId, templateId, clientId, state };
}

async function seedRefreshSchedules(
  app: Client,
  consent: Awaited<ReturnType<typeof seedOAuthConsent>>,
) {
  const { installationId, namespaceId, instanceId, actorId, templateId, clientId } = consent;
  const sourceId = "cs_" + randomUUID();
  const deviceId = "cs_" + randomUUID();
  await app.query(
    `INSERT INTO occ.credential_sources
       (id,namespace_id,name,type,config,owner_capability,state,created_at,token_service_instance_id,
        oauth_owner_principal_id,oauth_requested_scopes,oauth_granted_scopes,oauth_provenance,
        connection_template_id,oauth_consent_version,oauth_client_id,oauth_account)
     VALUES
       ($1,$3,'legacy-template','oauth2-refresh-token','{}','token_service','ready',now(),$4,
        $5,'{}','{}','connection_template',$6,2,$7,NULL),
       ($2,$3,'device-grant','oauth2-refresh-token','{}','token_service','ready',now(),$4,
        $5,'{}','{}','builtin_codex',NULL,NULL,NULL,'{"accountId":"fixture","planType":"team","isFedramp":false}')`,
    [sourceId, deviceId, namespaceId, instanceId, actorId, templateId, clientId],
  );
  const schedule = (id: string) => ({
    credential_source_id: id,
    secret_ref: {
      installationId,
      id: JSON.stringify(["token_service", instanceId, "credential_source", namespaceId, id]),
    },
    scheduled_version: randomUUID(),
    next_refresh_at: new Date("2020-01-01T00:00:00Z"),
  });
  const template = schedule(sourceId);
  const device = schedule(deviceId);
  for (const row of [template, device]) {
    await app.query(
      `INSERT INTO occ.connection_token_custody
         (namespace_id,credential_source_id,secret_ref,scheduled_version,next_refresh_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [
        namespaceId,
        row.credential_source_id,
        row.secret_ref,
        row.scheduled_version,
        row.next_refresh_at,
      ],
    );
  }
  return { template, device };
}

async function assertCallbackPolicy(app: Client, templateId: string) {
  const templates = postgresConnectionTemplates(app, async () => undefined);
  const originalVersion = await templates.findOAuthConnectionTemplateVersion(templateId, 2);
  assert.ok(originalVersion);
  assert.equal(
    originalVersion.oauthMetadata.observed?.authorizationResponseIssParameterSupported,
    true,
  );
  assert.equal(originalVersion.oauthMetadata.configured, false);
  assert.equal(originalVersion.oauthMetadata.useSharedCallback, false);

  const shared = "/oauth/callback";
  // Pin the registered callback for the seeded Google endpoints independently of the reader.
  const distinct = "/oauth/callback/V5B5jq5QUgRY9DD07OlLKw";
  let version = originalVersion.version;
  const save = (path: string, metadata: Record<string, unknown>) =>
    app.query(
      `INSERT INTO occ.oauth_connection_template_versions
         (template_id,version,issuer,mode,authorization_url,token_url,scopes,authorization_parameters,
          destinations,observed_metadata,callback_path,created_at)
       SELECT template_id,$2,issuer,mode,authorization_url,token_url,scopes,authorization_parameters,
         destinations,(observed_metadata - 'authorizationResponseIssParameterSupported') || $3::jsonb,$4,now()
       FROM occ.oauth_connection_template_versions WHERE template_id=$1 AND version=2`,
      [templateId, ++version, metadata, path],
    );
  const supported = { authorizationResponseIssParameterSupported: true };
  const unsupported = { authorizationResponseIssParameterSupported: false };
  // Configuring a replacement cannot upgrade the consent pinned to version 2.
  await save(shared, supported);
  await app.query("UPDATE occ.connection_templates SET current_version=$2 WHERE id=$1", [
    templateId,
    version,
  ]);
  const replacement = await templates.findOAuthConnectionTemplateVersion(templateId, version);
  assert.equal(replacement?.oauthMetadata.configured, true);
  assert.equal(replacement?.oauthMetadata.useSharedCallback, true);
  await save(distinct, {});
  const dedicated = await templates.findOAuthConnectionTemplateVersion(templateId, version);
  assert.equal(dedicated?.oauthMetadata.configured, true);
  assert.equal(dedicated?.oauthMetadata.useSharedCallback, false);
  await save(distinct, unsupported);
  const invalid = { code: "23514", constraint: "oauth_template_callback_shape" };
  await assert.rejects(save(shared, {}), invalid);
  await assert.rejects(save(shared, unsupported), invalid);
  await assert.rejects(save(distinct, supported), invalid);
  await assert.rejects(
    save(shared, { authorizationResponseIssParameterSupported: "true" }),
    invalid,
  );
  await assert.rejects(
    save(distinct, { authorizationResponseIssParameterSupported: null }),
    invalid,
  );
  await assert.rejects(save(shared, { ...supported, issuer: null }), invalid);
}

export async function assertOAuthTemplateUpgrade(
  { app, applicationUrl }: { app: Client; applicationUrl: string },
  upgrade: () => Promise<void>,
) {
  const consent = await seedOAuthConsent(app);
  const { template, device } = await seedRefreshSchedules(app, consent);
  const { namespaceId, clientId, templateId, state } = consent;

  await upgrade();

  assert.equal(
    (await app.query("SELECT id FROM occ.authentication_states WHERE id=$1", [state])).rowCount,
    0,
  );
  const saved = await app.query(
    `SELECT c.allowed_token_urls,v.callback_path,occ.oauth_client_matches_template($1,v.template_id,v.version,c.id) AS eligible
     FROM occ.oauth_clients c CROSS JOIN occ.oauth_connection_template_versions v
     WHERE c.id=$2 AND v.template_id=$3 AND v.version=2`,
    [namespaceId, clientId, templateId],
  );
  assert.deepEqual(saved.rows, [{ allowed_token_urls: [], callback_path: null, eligible: false }]);
  const custody = async (id: string) =>
    (
      await app.query(
        `SELECT credential_source_id,secret_ref,scheduled_version,next_refresh_at
       FROM occ.connection_token_custody WHERE namespace_id=$1 AND credential_source_id=$2`,
        [namespaceId, id],
      )
    ).rows;
  assert.deepEqual(await custody(template.credential_source_id), [
    { ...template, next_refresh_at: null },
  ]);
  assert.deepEqual(await custody(device.credential_source_id), [device]);

  await assertCallbackPolicy(app, templateId);
  await assertRetiredOAuthGrantRequiresConsent({
    applicationUrl,
    ...consent,
    template,
    device,
  });
}
