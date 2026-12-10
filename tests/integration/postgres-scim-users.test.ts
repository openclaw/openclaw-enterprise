import assert from "node:assert/strict";
import { verifyOffboardingFences } from "./postgres-scim-offboarding-cases.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import type { ScimConfigurationStatus } from "@openclaw-enterprise/contracts";
import { betterAuthIssuer } from "../../apps/controller/src/auth/configuration.ts";
import { oidcProviderId } from "../../apps/controller/src/auth/oidc.ts";
import { PostgresHumanAuthentication } from "../../packages/occ/src/state/human-authentication.ts";
import { manageScimSource } from "../../scripts/scim-source.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import { cookieHeaderFromSetCookie } from "../../packages/utils/src/index.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import {
  accountPrincipalId,
  assertConsoleSignIn,
  attachProvider,
  changeAccount,
  readAccount,
  clientAddresses,
  consoleOrigin,
  createAccount,
  currentSession,
  defaultInstallSettings,
  fakeOidc,
  fixtureOidcIssuer,
  oidcSignIn,
  oidcUpgradeSettings,
  passwordSignIn,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";

test("SCIM Users own the guarded OIDC lifecycle", requiresPostgres, async (t) => {
  let app: SignInApp;
  const source = "verified-directory";
  const clientId = "directory-client";
  const fixture = await preparePostgresSignInInstallation(t, () => [app], {
    oidc: true,
    email: "recovery@example.test",
    password: "test-recovery-password",
    secrets: {
      "occ-auth/secret": "synthetic-scim-auth-secret-at-least-32-bytes",
      "occ-oidc-login/client-id": clientId,
      "occ-oidc-login/client-secret": "synthetic-client-secret",
    },
  });
  const { pool, state, oidc } = fixture;
  const address = clientAddresses();
  const { admin, roles, accounts } = await fixture.onboard({
    remoteAddress: address(),
    accounts: {
      manual: { email: "manual@example.test", role: "admin" },
      successor: { email: "second-admin@example.test", role: "admin" },
    },
  });
  const installed = await state.loadInstallation();
  assert.ok(installed);
  const installation = installed.id;
  const provider = oidcProviderId({ issuer: fixtureOidcIssuer.issuer, clientId });
  const passwordHeaders = (account: { email: string; password: string }) =>
    signedInHeaders(app, consoleOrigin, account, address());
  const oidcLogin = (subject: string, claims: Record<string, unknown> = {}) =>
    oidcSignIn(app, consoleOrigin, oidc, { subject, claims }, address());
  const getConfiguration = (headers: Record<string, string>) =>
    app.inject({ method: "GET", url: "/api/auth/scim", headers });

  app = await fixture.composeApp(defaultInstallSettings);
  const passwordAdministrator = await passwordHeaders(admin);
  const beforeOidc = await getConfiguration(passwordAdministrator);
  assert.equal(beforeOidc.statusCode, 200);
  assert.deepEqual(beforeOidc.json().data.availability, {
    available: false,
    reason: "missing_oidc",
  });
  await app.close();
  app = await fixture.composeApp(oidcUpgradeSettings(admin.id));
  const recovery = await passwordHeaders(admin);
  const beforeRecoveryOnly = await getConfiguration(recovery);
  assert.equal(beforeRecoveryOnly.statusCode, 200);
  assert.deepEqual(beforeRecoveryOnly.json().data.availability, {
    available: false,
    reason: "missing_recovery",
  });
  assert.equal(
    (await attachProvider(app, recovery, accounts.manual.id, "oidc", "manual-sub")).statusCode,
    200,
  );
  assert.equal(
    (await attachProvider(app, recovery, admin.id, "oidc", "recovery-sub")).statusCode,
    200,
  );
  Object.assign(recovery, await passwordHeaders(admin));
  const manualLogin = await oidcLogin("manual-sub");
  const manualCookie = await assertConsoleSignIn(app, manualLogin.callback, accounts.manual.id);
  const manualPassword = await passwordHeaders(accounts.manual);
  const manualSessions = (
    await pool.query("SELECT id FROM occ.session WHERE user_id=$1", [accounts.manual.id])
  ).rows;
  assert.equal(manualSessions.length, 2);
  await app.close();
  await pool.query(
    "INSERT INTO occ.iam_groups(id,name) VALUES ('directory-test','directory-test')",
  );
  const enrollment = {
    admission: { groupsClaim: "groups", anyOf: ["admitted"] },
    groupIds: ["directory-test"],
    createAccount: { enabled: true, role: { id: roles.admin.id, scope: "installation" } },
  };
  const compose = (
    settings: Parameters<typeof fixture.composeApp>[0],
    defaultUserGroups: readonly string[] = [],
  ) =>
    fixture.composeApp(settings, {
      iamConfiguration: {
        defaultUserGroups,
        roles: [{ id: "owner", permissions: ["namespace:read"] }],
        ownerRole: "owner",
        roleBindings: [],
      },
    });
  app = await compose({
    ...oidcUpgradeSettings(admin.id),
    OCC_SCIM_SOURCE: source,
    OCC_SCIM_ANCHOR: "sub",
    OCC_AUTH_OIDC_SCOPES: "openid email",
    OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
    OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(enrollment),
  });
  const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  const base = endpoint + "/scim/v2";
  const servicePrincipalId = "spn_" + randomUUID();
  await pool.query("INSERT INTO occ.iam_identities(id,kind) VALUES ($1,'service_principal')", [
    servicePrincipalId,
  ]);
  const key = await app.inject({
    method: "POST",
    url: "/api/auth/service-keys",
    headers: recovery,
    payload: { servicePrincipalId, name: "scim-administration" },
  });
  assert.equal(key.statusCode, 201);
  const serviceHeaders = { "x-api-key": key.json().data.key };
  type Revision = Pick<ScimConfigurationStatus, "sourceId" | "version">;
  const administer = (
    operation: string,
    expected: number | Revision,
    headers: Record<string, string> = recovery,
  ) =>
    app.inject({
      method: "POST",
      url: "/api/auth/scim/" + operation,
      headers,
      payload:
        typeof expected === "number"
          ? { expectedSourceId: expected === 0 ? null : source, expectedVersion: expected }
          : { expectedSourceId: expected.sourceId, expectedVersion: expected.version },
    });
  const readConfiguration = async (headers: Record<string, string> = recovery) => {
    const response = await getConfiguration(headers);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    return response.json().data;
  };
  const mutate = async (
    operation: string,
    expected: number | Revision,
    status = 200,
    headers: Record<string, string> = recovery,
  ) => {
    const response = await administer(operation, expected, headers);
    assert.equal(response.statusCode, status);
    assert.equal(response.headers["cache-control"], "no-store");
    return response.json().data;
  };
  assert.equal((await administer("enable", 0, serviceHeaders)).statusCode, 403);
  // A single permission scoped to this Installation authorizes all SCIM operations.
  await pool.query(
    "INSERT INTO occ.iam_roles(id,name,permissions) VALUES ('scim-admin','scim-admin',$1::jsonb)",
    [JSON.stringify([{ action: "administer", resourceKind: "installation" }])],
  );
  await pool.query(
    `INSERT INTO occ.iam_access_bindings(id,identity_subject_id,role_id,resource_kind,resource_id)
     VALUES ('scim-admin',$1,'scim-admin','installation',$2)`,
    [servicePrincipalId, installation],
  );
  assert.ok(process.env.OCC_TEST_SCIM_OPERATOR_URL);
  const operator = new pg.Client({ connectionString: process.env.OCC_TEST_SCIM_OPERATOR_URL });
  await operator.connect();
  t.after(() => operator.end());
  const unconfigured = await readConfiguration(serviceHeaders);
  assert.equal(unconfigured.baseUrl, consoleOrigin + "/scim/v2");
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.enabled, false);
  assert.equal(unconfigured.version, 0);
  assert.deepEqual(unconfigured.token, { active: false, generation: 0 });
  assert.deepEqual(unconfigured.availability, { available: true });
  assert.equal(unconfigured.oidc.issuer, fixtureOidcIssuer.issuer);
  assert.equal(unconfigured.oidc.clientId, clientId);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/scim/enable",
        headers: recovery,
        payload: { expectedSourceId: null, expectedVersion: 0, sourceId: "caller-selected" },
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (await getConfiguration({ ...recovery, origin: "https://untrusted.example.test" })).statusCode,
    403,
  );
  const enabled = (await mutate("enable", 0, 200, serviceHeaders)).status;
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.version, 1);
  assert.equal(enabled.providerId, provider);
  assert.equal(enabled.sourceId, source);
  await mutate("enable", 0, 409);
  await mutate("token/rotate", 1, 409);
  const issued = await mutate("token/issue", 1, 200, serviceHeaders);
  let token = issued.bearer;
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(token), "invalid provisioning token format");
  const provisioningTokens = [token];
  assert.deepEqual(issued.status.token, { active: true, generation: 1 });
  assert.equal(issued.status.version, 2);
  await mutate("token/issue", 2, 409);
  assert.equal(JSON.stringify(await readConfiguration()).includes(token), false);
  assert.deepEqual(
    (
      await operator.query(
        "SELECT token_digest FROM occ.scim_sources WHERE installation_id=$1 AND source_id=$2",
        [installation, source],
      )
    ).rows,
    [{ token_digest: createHash("sha256").update(token).digest() }],
  );
  assert.deepEqual(
    (
      await pool.query(
        "SELECT actor_id,action FROM occ.audit_events WHERE action IN ('authentication.scim.configuration.enable','authentication.scim.configuration.issue') ORDER BY action",
      )
    ).rows,
    [
      { actor_id: servicePrincipalId, action: "authentication.scim.configuration.enable" },
      { actor_id: servicePrincipalId, action: "authentication.scim.configuration.issue" },
    ],
  );
  assert.equal(issued.status.lastOperation, "issue");
  assert.deepEqual(enabled.oidc.enrollment, { createAccount: true, assignGroups: true });
  for (const sql of [
    "SELECT token_digest FROM occ.scim_sources",
    "UPDATE occ.scim_sources SET token_digest=NULL",
  ]) {
    await assert.rejects(pool.query(sql), { code: "42501" });
  }
  const admission = new PostgresHumanAuthentication(
    state,
    installation,
    betterAuthIssuer(installation),
    {
      externalProviderIds: [provider],
      scimDirectory: { source, provider },
    },
  );
  for (const { id } of manualSessions) {
    await assert.rejects(
      state.transactReadCommitted((unit) => admission.holdSession(unit, accounts.manual.id, id)),
      /no longer current/,
    );
  }
  for (const cookie of [manualCookie, manualPassword.cookie]) {
    assert.ok(!(await currentSession(app, cookie))?.user);
  }
  assert.equal((await currentSession(app, recovery.cookie)).user.id, admin.id);
  const tokenDirectory = await temporaryDirectory(t, "scim-source-");
  const manage = (
    operation: string,
    selectedSource: string,
    issuer: string,
    generation: number,
    anchor: string,
    output?: string,
  ) =>
    manageScimSource(operator, [
      operation,
      installation,
      selectedSource,
      issuer,
      clientId,
      String(generation),
      ...(anchor === "sub" ? [] : ["--" + anchor]),
      ...(output === undefined ? [] : [output]),
    ]);
  const tokenFromFile = async (path: string) => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      assert.ok(info.isFile());
      assert.equal(info.uid, process.getuid?.());
      assert.equal(info.mode & 0o7777, 0o600);
      const value = (await file.readFile("utf8")).trim();
      assert.ok(/^[A-Za-z0-9_-]{43}$/.test(value), "invalid private provisioning token format");
      provisioningTokens.push(value);
      return value;
    } finally {
      await file.close();
    }
  };
  // Only the in-process requests below may use credentials from the operator's files.
  let injectedToken: string;
  const media = "application/scim+json";
  const injectScim = async (
    path: string,
    method: "GET" | "PUT" | "PATCH" | "POST" | "DELETE",
    status: number,
    body?: Record<string, unknown>,
  ) => {
    const response = await app.inject({
      method,
      url: "/scim/v2" + path,
      headers: {
        authorization: "Bearer " + injectedToken,
        ...(body === undefined ? {} : { "content-type": media }),
      },
      ...(body === undefined ? {} : { payload: body }),
    });
    assert.equal(
      response.statusCode,
      status,
      method + " " + path + " returned " + response.statusCode,
    );
    if (status !== 204) {
      assert.match(String(response.headers["content-type"]), /^application\/scim\+json/);
      return response.json();
    }
  };
  const request = (path: string, method = "GET", body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { authorization: "Bearer " + token, ...(body ? { "content-type": media } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  async function check(path: string, method: string, status: number, body?: unknown) {
    const res = await request(path, method, body);
    assert.equal(res.status, status, method + " " + path + " returned " + res.status);
    if (status !== 204) {
      assert.match(res.headers.get("content-type") ?? "", /^application\/scim\+json/);
      return res.json();
    }
  }
  async function waitForBlockedUserRequest(pid: number) {
    let blocked = false;
    for (let poll = 0; poll < 100 && !blocked; poll++) {
      blocked = (
        await pool.query(
          "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked",
          [pid],
        )
      ).rows[0].blocked;
      if (!blocked) {
        await delay(20);
      }
    }
    assert.ok(blocked);
  }
  async function waitForBlockers(pid: number, count: number) {
    let blocked = 0;
    for (let poll = 0; poll < 100 && blocked < count; poll++) {
      blocked = (
        await pool.query(
          `WITH RECURSIVE waiting(pid) AS (
          SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
          UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*)::int AS blocked FROM waiting`,
          [pid],
        )
      ).rows[0].blocked;
      if (blocked < count) {
        await delay(20);
      }
    }
    assert.equal(blocked, count);
  }
  const subject = "immutable-provider-sub";
  const core = "urn:ietf:params:scim:schemas:core:2.0:User";
  const email = "profile@example.test";
  const profile = {
    schemas: [core],
    userName: "directory-user",
    externalId: subject,
    emails: [{ value: email }],
  };
  const login = (sub: string, claims: Record<string, unknown> = {}) =>
    oidcLogin(sub, { email, email_verified: true, groups: ["admitted"], ...claims });
  const signInManual = async (id: string) => {
    const cookie = await assertConsoleSignIn(app, (await login("manual-sub")).callback, id);
    const session = await currentSession(app, cookie);
    return { origin: consoleOrigin, cookie, "x-occ-session-key": session.sessionKey };
  };
  const replace = (key: string, value: unknown) => ({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    Operations: [{ op: "replace", path: key, value }],
  });
  const patch = (active: boolean) => replace("active", active);
  await check("/ResourceTypes", "GET", 200);
  const user = await check("/Users", "POST", 201, profile);
  const path = "/Users/" + user.id;
  assert.equal(user.displayName, email);
  assert.equal(
    (await pool.query("SELECT directory_anchor FROM occ.scim_users WHERE user_id=$1", [user.id]))
      .rows[0].directory_anchor,
    subject,
  );
  // PostgreSQL rejects a method belonging to another user even when its provider and subject exist.
  const manualMethod = await pool.query(
    "SELECT id FROM occ.account WHERE user_id=$1 AND provider_id=$2",
    [accounts.manual.id, provider],
  );
  assert.equal(manualMethod.rowCount, 1);
  await assert.rejects(
    pool.query(
      "UPDATE occ.scim_users SET method_id=$2,directory_anchor='manual-sub' WHERE user_id=$1",
      [user.id, manualMethod.rows[0].id],
    ),
    { code: "42501" },
  );
  const metadataSubject = "renamed-directory-metadata";
  await t.test("profile selection, retry lookup and failed updates are atomic", async () => {
    const candidate = {
      userName: "  Profile-Fallback@Example.Test ",
      externalId: "profile-fallback",
      name: { formatted: "Formatted Name" },
      displayName: "  ",
    };
    const sent = await request("/Users", "POST", candidate);
    assert.equal(sent.status, 201);
    // The client loses the response body before it learns the assigned ID.
    assert.ok(sent.body);
    await sent.body.cancel();
    const lookup = await check(
      "/Users?filter=" +
        encodeURIComponent("userName eq " + JSON.stringify(candidate.userName.toUpperCase())),
      "GET",
      200,
    );
    assert.equal(lookup.totalResults, 1);
    const record = lookup.Resources[0];
    assert.equal(record.externalId, candidate.externalId);
    assert.equal(record.displayName, "Formatted Name");
    const url = "/Users/" + record.id;
    await check("/Users", "POST", 409, candidate);
    const addresses = [
      { value: "first@example.test" },
      { value: "  SECOND@EXAMPLE.TEST  ", primary: true },
    ];
    const named = await check(url, "PUT", 200, {
      ...candidate,
      emails: addresses,
      displayName: "Directory Name",
    });
    assert.equal(named.displayName, "Directory Name");
    assert.equal(named.emails[1].value, "second@example.test");
    assert.equal(
      (await check(url, "PUT", 200, { userName: "no-email-login", emails: addresses })).displayName,
      "second@example.test",
    );
    const before = await check(url, "GET", 200);
    const deactivate = patch(false);
    for (const [status, change] of [
      [400, { userName: "   " }],
      [400, { emails: addresses.map(({ value }) => ({ value })) }],
      [400, { emails: [] }],
      [400, { emails: [{ value: "bad" }] }],
      [400, { displayName: "x".repeat(201) }],
      [409, { userName: profile.userName.toUpperCase() }],
      [409, { userName: email.toUpperCase() }],
      [409, { emails: profile.emails }],
    ] as const) {
      await check(url, "PUT", status, { ...before, ...change });
      await check(url, "PATCH", status, {
        schemas: deactivate.schemas,
        Operations: [...deactivate.Operations, { op: "replace", value: change }],
      });
      assert.deepEqual(await check(url, "GET", 200), before);
    }
    // Another account can later acquire the username as its primary email.
    const alias = "alias@example.test";
    await check(url, "PATCH", 200, replace("userName", alias));
    const other = await check("/Users", "POST", 201, {
      userName: "other-login",
      emails: [{ value: alias }],
    });
    assert.equal((await check(url, "PATCH", 200, deactivate)).active, false);
    await check(url, "PATCH", 200, replace("userName", alias.toUpperCase()));
    await check("/Users/" + other.id, "DELETE", 204);
    // Directory clients can send their usual media type on a bodyless DELETE.
    const typedDelete = (body?: string) =>
      fetch(base + url, {
        method: "DELETE",
        headers: { authorization: "Bearer " + token, "content-type": media },
        ...(body === undefined ? {} : { body }),
      });
    assert.equal((await typedDelete("{")).status, 400);
    assert.equal((await typedDelete()).status, 204);
  });
  await t.test("an accepted profile at both input limits can still be deactivated", async () => {
    const address = "user@" + ("a".repeat(50) + ".").repeat(4) + "test";
    const body = {
      schemas: [core],
      userName: address,
      externalId: "bounded",
      nickName: "",
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => ["custom" + i, "é".repeat(532)])),
    };
    body.nickName = "x".repeat(
      65536 - Buffer.byteLength(JSON.stringify({ ...body, active: true })),
    );
    await check("/Users", "POST", 400, { ...body, nickName: body.nickName + "x" });
    const created = await check("/Users", "POST", 201, body);
    assert.equal(created.displayName, address.slice(0, 200));
    const url = "/Users/" + created.id;
    const result = await check(url, "PATCH", 200, {
      schemas: patch(false).schemas,
      Operations: [{ op: "replace", value: { active: false } }],
    });
    assert.equal(result.active, false);
    assert.equal(result.externalId, body.externalId);
    await check(url, "DELETE", 204);
  });
  const renamed = await check(path, "PATCH", 200, replace("externalId", metadataSubject));
  assert.equal(renamed.id, user.id);
  assert.equal(renamed.externalId, metadataSubject);
  // A verified email on a different subject cannot transfer the binding.
  assert.match(
    (await login(metadataSubject, { email: "other@example.test" })).callback.headers.location,
    /authError=/,
  );
  assert.match(
    (await login("different-subject", { email_verified: true })).callback.headers.location,
    /authError=/,
  );
  await assertConsoleSignIn(
    app,
    (await login(subject, { email: " PROFILE@EXAMPLE.TEST " })).callback,
    user.id,
  );
  assert.equal(oidc.authorizations.at(-1)?.scope, "openid email");
  assert.match((await login(metadataSubject)).callback.headers.location, /authError=/);
  assert.deepEqual(
    (
      await pool.query(
        "SELECT s.directory_anchor, s.external_id, m.account_id FROM occ.scim_users s JOIN occ.account m ON m.id=s.method_id WHERE s.user_id=$1",
        [user.id],
      )
    ).rows,
    [{ directory_anchor: subject, external_id: metadataSubject, account_id: subject }],
  );
  // The persisted association is a one-time transition, including for direct application-role writes.
  await assert.rejects(
    pool.query("UPDATE occ.scim_users SET method_id=NULL,directory_anchor=NULL WHERE user_id=$1", [
      user.id,
    ]),
    { code: "42501" },
  );
  // Directory provisioning does not waive the OIDC admission claim.
  assert.match((await login(subject, { groups: [] })).callback.headers.location, /authError=/);
  // A bound subject remains authoritative when the provider stops returning email claims.
  await assertConsoleSignIn(
    app,
    (await oidcLogin(subject, { groups: ["admitted"] })).callback,
    user.id,
  );
  await assertConsoleSignIn(
    app,
    (await login(subject, { email: "changed@example.test" })).callback,
    user.id,
  );
  const heldAssociation = await check("/Users", "POST", 201, {
    userName: "held-association",
    emails: [{ value: "held-association@example.test" }],
  });
  // Start with the email scope while enabled, then delay the verified callback across disable.
  const heldLogin = await app.inject({
    method: "POST",
    url: "/api/auth/providers/oidc/start",
    headers: { origin: consoleOrigin },
    remoteAddress: address(),
  });
  assert.equal(heldLogin.statusCode, 200);
  const heldLoginUrl = heldLogin.json().data.url;
  assert.equal(new URL(heldLoginUrl).searchParams.get("scope"), "openid email");
  const heldLoginCode = oidc.authorize(heldLoginUrl, {
    subject: "held-subject",
    claims: { email: "held-association@example.test", email_verified: true, groups: ["admitted"] },
  });
  const configurationLocker = await pool.connect();
  let disabledConfiguration;
  let pendingUpdate;
  let pendingDisable;
  try {
    await configurationLocker.query("BEGIN");
    const locked = await configurationLocker.query(
      'SELECT pg_backend_pid() AS pid FROM occ."user" WHERE id=$1 FOR UPDATE',
      [user.id],
    );
    pendingUpdate = request(path, "PATCH", replace("displayName", "Directory User"));
    await waitForBlockers(locked.rows[0].pid, 1);
    pendingDisable = administer("disable", 2);
    await waitForBlockers(locked.rows[0].pid, 2);
    await configurationLocker.query("COMMIT");
    assert.equal((await pendingUpdate).status, 200);
    const response = await pendingDisable;
    assert.equal(response.statusCode, 200);
    disabledConfiguration = response.json().data.status;
  } finally {
    await configurationLocker.query("ROLLBACK");
    configurationLocker.release();
    await Promise.allSettled([pendingUpdate, pendingDisable].filter(Boolean));
  }
  assert.equal(disabledConfiguration.enabled, false);
  assert.equal(disabledConfiguration.version, 3);
  assert.deepEqual(disabledConfiguration.token, { active: false, generation: 2 });
  await check("/Users", "GET", 401);
  const heldCallback = await app.inject({
    url: `/api/auth/providers/oidc/callback?state=${new URL(heldLoginUrl).searchParams.get("state")}&code=${heldLoginCode}`,
    headers: { cookie: cookieHeaderFromSetCookie(heldLogin.headers["set-cookie"]) },
    remoteAddress: address(),
  });
  assert.match(heldCallback.headers.location ?? "", /authError=oidc/);
  assert.deepEqual(
    (
      await pool.query("SELECT method_id,directory_anchor FROM occ.scim_users WHERE user_id=$1", [
        heldAssociation.id,
      ])
    ).rows,
    [{ method_id: null, directory_anchor: null }],
  );
  assert.equal(
    (
      await pool.query(
        "SELECT id FROM occ.account WHERE provider_id=$1 AND account_id='held-subject'",
        [provider],
      )
    ).rowCount,
    0,
  );
  await assertConsoleSignIn(
    app,
    (await oidcLogin(subject, { groups: ["admitted"] })).callback,
    user.id,
  );
  assert.equal(oidc.authorizations.at(-1)?.scope, "openid email");
  assert.equal(
    (await passwordSignIn(app, consoleOrigin, accounts.manual, address())).statusCode,
    401,
  );
  await mutate("token/rotate", 3, 409);
  await mutate("token/issue", 3, 409);
  // A locally attached user regains enrollment at sign-in and can administer
  // SCIM with a grant scoped to this Installation.
  const manualHeaders = await signInManual(accounts.manual.id);
  const inEnrollmentGroup = async (id: string) =>
    (
      await pool.query(
        "SELECT 1 FROM occ.iam_group_memberships WHERE group_id='directory-test' AND principal_id=$1",
        [await accountPrincipalId(pool, id)],
      )
    ).rowCount === 1;
  assert.equal(await inEnrollmentGroup(accounts.manual.id), true);
  assert.equal(await inEnrollmentGroup(user.id), false);
  const reenabled = (await mutate("enable", 3, 200, manualHeaders)).status;
  assert.equal(reenabled.version, 4);
  assert.equal(reenabled.sourceId, source);
  await check("/Users", "GET", 401);
  token = (await mutate("token/issue", 4)).bearer;
  provisioningTokens.push(token);
  await check("/Users", "GET", 200);
  assert.match((await login("manual-sub")).callback.headers.location, /authError=/);
  await check("/Users/" + heldAssociation.id, "DELETE", 204);
  await t.test(
    "an email alone cannot claim an unlinked account even when callbacks race",
    async () => {
      const candidate = await check("/Users", "POST", 201, {
        userName: "association-race@example.test",
      });
      const results = await Promise.all(
        ["racing-subject-a", "racing-subject-b"].map((subject) =>
          login(subject, { email: candidate.userName }),
        ),
      );
      for (const result of results) {
        assert.match(result.callback.headers.location, /authError=/);
      }
      assert.equal(
        (await pool.query("SELECT 1 FROM occ.account WHERE user_id=$1", [candidate.id])).rowCount,
        0,
      );
      await check("/Users/" + candidate.id, "DELETE", 204);
    },
  );
  await t.test("a committed association survives a later session transaction failure", async () => {
    const retryEmail = "association-retry@example.test";
    const candidate = await check("/Users", "POST", 201, {
      userName: "association-retry",
      externalId: "committed-subject",
      emails: [{ value: retryEmail }],
    });
    await operator.query(
      "CREATE FUNCTION occ.test_scim_session_refusal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture denial'; END $$",
    );
    await operator.query(
      "CREATE TRIGGER test_scim_session_refusal BEFORE INSERT ON occ.session FOR EACH ROW EXECUTE FUNCTION occ.test_scim_session_refusal()",
    );
    try {
      assert.match(
        (await login("committed-subject", { email: retryEmail })).callback.headers.location,
        /authError=/,
      );
    } finally {
      await operator.query("DROP TRIGGER test_scim_session_refusal ON occ.session");
      await operator.query("DROP FUNCTION occ.test_scim_session_refusal()");
    }
    assert.deepEqual(
      (
        await pool.query("SELECT directory_anchor FROM occ.scim_users WHERE user_id=$1", [
          candidate.id,
        ])
      ).rows,
      [{ directory_anchor: "committed-subject" }],
    );
    assert.equal(
      (await pool.query("SELECT id FROM occ.session WHERE user_id=$1", [candidate.id])).rowCount,
      0,
    );
    await assertConsoleSignIn(
      app,
      (await login("committed-subject", { email: retryEmail })).callback,
      candidate.id,
    );
    await check("/Users/" + candidate.id, "DELETE", 204);
  });
  const discardedPassword = randomUUID();
  const pendingProfile = {
    schemas: [core],
    userName: "unlinked-user",
    emails: [{ value: "unlinked@example.test" }],
    userType: "service_principal",
    password: discardedPassword,
    roles: [{ value: "admin" }],
    groups: [{ value: "directory-test" }],
  };
  const verifyNoPassword = (body: object) => {
    assert.equal(Object.hasOwn(body, "password"), false);
    assert.equal(JSON.stringify(body).includes(discardedPassword), false);
  };
  const pending = await check("/users", "POST", 201, pendingProfile);
  const pendingPath = "/users/" + pending.id;
  verifyNoPassword(pending);
  assert.equal(pending.externalId, undefined);
  verifyNoPassword(await check(pendingPath, "GET", 200));
  const pendingList = await check(
    "/users?filter=" + encodeURIComponent('userName eq "unlinked-user"'),
    "GET",
    200,
  );
  assert.equal(pendingList.totalResults, 1);
  verifyNoPassword(pendingList.Resources[0]);
  verifyNoPassword(await check(pendingPath, "PUT", 200, pendingProfile));
  verifyNoPassword(await check(pendingPath, "PATCH", 200, replace("password", discardedPassword)));
  const pendingPrincipal = await accountPrincipalId(pool, pending.id);
  assert.deepEqual(
    (
      await pool.query("SELECT kind FROM occ.iam_identities WHERE id=$1 AND subject=$2", [
        pendingPrincipal,
        pending.id,
      ])
    ).rows,
    [{ kind: "principal" }],
  );
  assert.equal(
    (
      await pool.query(
        "SELECT id FROM occ.iam_access_bindings WHERE identity_subject_id=$1 UNION ALL SELECT group_id FROM occ.iam_group_memberships WHERE principal_id=$1",
        [pendingPrincipal],
      )
    ).rowCount,
    0,
  );
  await pool.query(
    "INSERT INTO occ.iam_access_bindings(id,identity_subject_id,role_id) VALUES ($1,$2,$3)",
    ["binding-" + randomUUID(), pendingPrincipal, roles.reader.id],
  );
  const attemptedSubject = "metadata-only-no-anchor";
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    const {
      rows: [{ pid }],
    } = await lock.query('SELECT pg_backend_pid() AS pid FROM occ."user" WHERE id=$1 FOR UPDATE', [
      pending.id,
    ]);
    const updating = request(pendingPath, "PATCH", replace("externalId", attemptedSubject));
    await waitForBlockedUserRequest(pid);
    assert.match(
      (await login(attemptedSubject, { email: "unlinked@example.test" })).callback.headers.location,
      /authError=/,
    );
    await lock.query("COMMIT");
    assert.equal((await updating).status, 200);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  assert.match(
    (await login(attemptedSubject, { email: "unlinked@example.test" })).callback.headers.location,
    /authError=/,
  );
  assert.deepEqual(
    (
      await pool.query(
        "SELECT directory_anchor,method_id,external_id FROM occ.scim_users WHERE user_id=$1",
        [pending.id],
      )
    ).rows,
    [{ directory_anchor: null, method_id: null, external_id: attemptedSubject }],
  );
  assert.equal(
    (
      await pool.query(
        "SELECT id FROM occ.iam_access_bindings WHERE identity_subject_id=$1 AND role_id=$2",
        [pendingPrincipal, roles.reader.id],
      )
    ).rowCount,
    1,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT id FROM occ.account WHERE user_id=$1 UNION ALL SELECT id FROM occ.session WHERE user_id=$1",
        [pending.id],
      )
    ).rowCount,
    0,
  );
  assert.deepEqual(
    (
      await operator.query(
        "SELECT EXISTS(SELECT FROM occ.scim_users WHERE profile ? 'password' OR strpos(profile::text,$1)>0) AS profile, EXISTS(SELECT FROM occ.audit_events a WHERE strpos(to_jsonb(a)::text,$1)>0) AS audit",
        [discardedPassword],
      )
    ).rows,
    [{ profile: false, audit: false }],
  );
  await check(pendingPath, "DELETE", 204);
  await t.test(
    "directory profile replacement preserves descriptive metadata and discards password input",
    async () => {
      const workEmail = "provisioned-person@example.test";
      const descriptive = {
        photos: [{ value: "https://images.example.test/person.png", type: "photo" }],
        employeeNumber: "employee-123",
        manager: {
          displayName: "Manager",
          email: "manager@example.test",
          managerId: "manager-123",
        },
      };
      const created = await check("/Users", "POST", 201, {
        schemas: [core],
        userName: workEmail,
        externalId: "",
        active: "True",
        password: discardedPassword,
        name: { givenName: "Initial", familyName: "Person" },
        displayName: "Initial Person",
        emails: [{ value: workEmail, type: "work", primary: true }],
        locale: "en-US",
        groups: [],
        ...descriptive,
      });
      const resourcePath = "/Users/" + created.id;
      verifyNoPassword(created);
      assert.equal(created.active, true);
      const replaced = await check(resourcePath, "PUT", 200, {
        ...created,
        password: discardedPassword,
        name: { givenName: "Revised", middleName: "Middle", familyName: "Person" },
      });
      assert.equal(replaced.name.middleName, "Middle");
      verifyNoPassword(replaced);
      for (const resource of [created, replaced]) {
        assert.equal(resource.externalId, undefined);
        assert.deepEqual(resource.photos, descriptive.photos);
        assert.equal(resource.employeeNumber, descriptive.employeeNumber);
        assert.deepEqual(resource.manager, descriptive.manager);
      }
      const disabled = await check(resourcePath, "PATCH", 200, {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", value: { active: "False" } }],
      });
      verifyNoPassword(disabled);
      assert.equal((await check(resourcePath, "GET", 200)).active, false);
      assert.deepEqual(
        (
          await pool.query(
            "SELECT identity_only,password IS NULL AS no_password FROM occ.account WHERE user_id=$1",
            [created.id],
          )
        ).rows,
        [],
      );
      await check(resourcePath, "DELETE", 204);
    },
  );
  await t.test(
    "only the IdP can change activation, administrators can revoke sessions",
    async () => {
      const signed = await assertConsoleSignIn(app, (await login(subject)).callback, user.id);
      assert.equal((await changeAccount(app, recovery, user.id, "revoke")).statusCode, 200);
      assert.ok(!(await currentSession(app, signed))?.user);
      assert.equal((await check(path, "GET", 200)).active, true);
      await assertConsoleSignIn(app, (await login(subject)).callback, user.id);
      const { version } = await readAccount(app, recovery, user.id);
      const [denied, left, right] = await Promise.all([
        changeAccount(app, recovery, user.id, "disable", version),
        request(path, "PATCH", patch(false)),
        request(path, "PATCH", patch(false)),
      ]);
      assert.equal(denied.statusCode, 409);
      assert.equal(left.status, 200);
      assert.equal(right.status, 200);
      assert.equal((await changeAccount(app, recovery, user.id, "enable")).statusCode, 409);
      assert.equal((await changeAccount(app, recovery, user.id, "revoke")).statusCode, 200);
      assert.match((await login(subject)).callback.headers.location, /authError=/);
      await check(path, "PATCH", 200, patch(true));
      assert.ok(!(await currentSession(app, signed))?.user);
    },
  );
  const administrator = await passwordHeaders(admin);
  assert.equal(
    (await attachProvider(app, administrator, user.id, "oidc", "other-method")).statusCode,
    409,
  );
  await check("/Users/" + admin.id, "DELETE", 404);
  // An exact provider match cannot transfer recovery, even under a new email.
  await check("/Users", "POST", 409, {
    externalId: "recovery-sub",
    userName: "renamed-recovery@example.test",
  });
  assert.equal((await currentSession(app, recovery.cookie)).user.id, admin.id);
  const claimSubject = (signInSubject: string) => ({
    text: `INSERT INTO occ.account(id,account_id,provider_id,user_id,created_at,updated_at,identity_only)
           VALUES ($1,$2,$3,$4,now(),now(),true)`,
    values: [randomUUID(), signInSubject, provider, accounts.successor.id],
  });
  let returningUserId: string;
  await t.test(
    "reactivation preserves ownership and direct grants, deletion retires the owner",
    async () => {
      const userId = accounts.manual.id;
      const principal = await accountPrincipalId(pool, userId);
      // The initial account's administrator grant is scoped to the Installation.
      // Give it Namespace create through a native group, which deletion withdraws.
      await pool.query("INSERT INTO occ.iam_groups(id,name) VALUES ('creators','creators')");
      await pool.query(
        "INSERT INTO occ.iam_roles(id,name,permissions) VALUES ('creator','creator',$1::jsonb)",
        [JSON.stringify([{ action: "create", resourceKind: "namespace" }])],
      );
      await pool.query(
        "INSERT INTO occ.iam_access_bindings(id,group_subject_id,role_id) VALUES ('creator-binding','creators','creator')",
      );
      await pool.query(
        "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ('creators',$1)",
        [principal],
      );
      const target = {
        externalId: "manual-sub",
        userName: "manual-name",
        emails: [{ value: accounts.manual.email }],
      };
      await check("/Users", "POST", 409, { ...target, externalId: "unrelated" });
      // The signed subject and address must never identify two different accounts.
      await check("/Users", "POST", 409, {
        ...target,
        emails: [{ value: accounts.successor.email }],
      });
      const taken = await check("/Users", "POST", 201, target);
      assert.notEqual(taken.id, userId);
      let headers = await signInManual(userId);
      const current = await readConfiguration(headers);
      assert.equal(current.capabilities.groups, false);
      const resource = await app.inject({
        method: "POST",
        url: "/namespaces",
        headers,
        payload: { name: "Retained resource" },
      });
      assert.equal(resource.statusCode, 201, resource.body);
      const namespaceId = resource.json().data.id;
      const url = "/namespaces/" + namespaceId;
      const path = "/Users/" + taken.id;
      await check(path, "PATCH", 200, patch(false));
      assert.ok(!(await currentSession(app, headers.cookie))?.user);
      await check(path, "PATCH", 200, patch(true));
      headers = await signInManual(userId);
      assert.equal((await app.inject({ url, headers })).statusCode, 200);
      assert.equal((await getConfiguration(headers)).statusCode, 200);

      // A stale writer cannot reassign the sign-in subject or grant the former owner access.
      const stale = await pool.connect();
      try {
        await stale.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await stale.query("SELECT pg_current_snapshot()");
        await check(path, "DELETE", 204);
        await stale.query("SET CONSTRAINTS occ.reserve_scim_anchor IMMEDIATE");
        await stale.query("SAVEPOINT claim");
        await assert.rejects(stale.query(claimSubject("manual-sub")), { code: "23514" });
        await stale.query("ROLLBACK TO claim");
        await assert.rejects(
          stale.query(
            "INSERT INTO occ.iam_access_bindings(id,identity_subject_id,role_id) VALUES ('late-grant',$1,'creator')",
            [principal],
          ),
          { code: "40001" },
        );
      } finally {
        await stale.query("ROLLBACK");
        stale.release();
      }
      assert.ok(!(await currentSession(app, headers.cookie))?.user);
      const retired = await readAccount(app, recovery, userId);
      assert.equal(retired.disabled, true);
      assert.deepEqual(retired.methods, []);
      assert.equal((await changeAccount(app, recovery, userId, "enable")).statusCode, 409);
      assert.deepEqual(
        (
          await pool.query("SELECT id FROM occ.iam_access_bindings WHERE identity_subject_id=$1", [
            principal,
          ])
        ).rows,
        [{ id: "binding_owner_" + namespaceId }],
      );

      const returning = await check("/Users", "POST", 201, target);
      assert.notEqual(returning.id, taken.id);
      returningUserId = returning.id;
      assert.notEqual(returningUserId, userId);
      assert.notEqual(await accountPrincipalId(pool, returningUserId), principal);
      assert.ok(!(await currentSession(app, headers.cookie))?.user);
      headers = await signInManual(returningUserId);
      assert.equal((await app.inject({ url, headers })).statusCode, 403);
      assert.equal((await getConfiguration(headers)).statusCode, 403);
      assert.equal((await administer("token/rotate", current.version, headers)).statusCode, 403);
      await check("/Users/" + taken.id, "GET", 404);
    },
  );
  await check("/Users", "POST", 409, {
    ...profile,
    userName: "other-name",
    externalId: "different-sub",
    emails: [{ value: admin.email }],
  });
  await operator.query(
    "CREATE FUNCTION occ.test_scim_audit_refusal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture denial'; END $$",
  );
  await operator.query(
    "CREATE TRIGGER test_scim_audit_refusal BEFORE INSERT ON occ.audit_events FOR EACH ROW WHEN (NEW.action='authentication.scim.update') EXECUTE FUNCTION occ.test_scim_audit_refusal()",
  );
  try {
    await check(path, "PATCH", 503, patch(false));
  } finally {
    await operator.query("DROP TRIGGER test_scim_audit_refusal ON occ.audit_events");
    await operator.query("DROP FUNCTION occ.test_scim_audit_refusal()");
  }
  assert.equal((await check(path, "GET", 200)).active, true);
  const recoveryPrincipal = await accountPrincipalId(pool, admin.id);
  const saved = await operator.query(
    "DELETE FROM occ.iam_access_bindings WHERE identity_subject_id=$1 RETURNING *",
    [recoveryPrincipal],
  );
  assert.ok(saved.rows.length > 0);
  try {
    await check(path, "PATCH", 200, patch(false));
    await check(path, "PATCH", 200, patch(true));
  } finally {
    await operator.query(
      "INSERT INTO occ.iam_access_bindings SELECT * FROM jsonb_populate_recordset(NULL::occ.iam_access_bindings,$1::jsonb)",
      [JSON.stringify(saved.rows)],
    );
  }
  assert.equal((await check(path, "GET", 200)).active, true);
  // Withdraw earlier successful sessions so the offboarding fence observes one current session.
  await check(path, "PATCH", 200, patch(false));
  await check(path, "PATCH", 200, patch(true));
  await t.test(
    "parallel offboarding does not depend on unrelated administrator policy locks",
    async () => {
      const other = await check("/Users", "POST", 201, {
        userName: "parallel-offboarding@example.test",
      });
      await assertConsoleSignIn(app, (await login(subject)).callback, user.id);
      await verifyOffboardingFences(
        pool,
        installation,
        user.id,
        () => request(path, "PATCH", patch(false)),
        () => request("/Users/" + other.id, "DELETE"),
      );
      await check("/Users/" + other.id, "GET", 404);
      assert.equal((await check(path, "GET", 200)).active, false);
    },
  );
  // Recover a lost activation response by ID before withdrawing access again.
  const activation = await request(path, "PATCH", patch(true));
  assert.equal(activation.status, 200);
  assert.ok(activation.body);
  await activation.body.cancel();
  assert.equal((await check(path, "GET", 200)).active, true);
  const cookie = await assertConsoleSignIn(app, (await login(subject)).callback, user.id);
  const principal = await accountPrincipalId(pool, user.id);
  const grants = await pool.query(
    "SELECT id FROM occ.iam_access_bindings WHERE identity_subject_id=$1 UNION ALL SELECT group_id FROM occ.iam_group_memberships WHERE principal_id=$1",
    [principal],
  );
  assert.equal(grants.rowCount, 0);
  assert.equal((await passwordSignIn(app, consoleOrigin, admin, address())).statusCode, 200);
  assert.equal(
    (await passwordSignIn(app, consoleOrigin, { email, password: admin.password }, address()))
      .statusCode,
    401,
  );
  const held = await pool.connect();
  try {
    await held.query("BEGIN");
    const {
      rows: [{ pid }],
    } = await held.query('SELECT pg_backend_pid() AS pid FROM occ."user" WHERE id=$1 FOR UPDATE', [
      user.id,
    ]);
    const disabling = request(path, "PATCH", patch(false));
    await waitForBlockedUserRequest(pid);
    await held.query(
      "SELECT user_id FROM occ.human_authentication_accounts WHERE user_id=$1 FOR UPDATE NOWAIT",
      [user.id],
    );
    const racing = login(subject);
    await held.query("COMMIT");
    assert.equal((await disabling).status, 200);
    await racing;
  } finally {
    await held.query("ROLLBACK");
    held.release();
  }
  assert.equal(
    (await pool.query("SELECT id FROM occ.session WHERE user_id=$1", [user.id])).rowCount,
    0,
  );
  assert.ok(!(await currentSession(app, cookie))?.user);
  assert.equal((await check(path, "GET", 200)).active, false);
  assert.equal(
    (await check(path, "PUT", 200, { ...profile, externalId: metadataSubject })).active,
    false,
  );
  assert.match((await login(subject)).callback.headers.location, /authError=/);
  assert.equal((await check(path, "PATCH", 200, patch(true))).active, true);
  assert.ok(!(await currentSession(app, cookie))?.user);
  await assertConsoleSignIn(app, (await login(subject)).callback, user.id);
  await check(path, "DELETE", 204);
  await check(path, "GET", 404);
  // No sign-in method remains, but the stable subject is still reserved.
  await assert.rejects(pool.query(claimSubject(subject)), { code: "23505" });
  const recreated = await check("/Users", "POST", 201, profile);
  assert.notEqual(recreated.id, user.id);
  assert.notEqual(await accountPrincipalId(pool, recreated.id), principal);
  await check(path, "GET", 404);
  await check(path, "DELETE", 404);
  await check(path, "PATCH", 404, patch(true));
  await assertConsoleSignIn(app, (await login(subject)).callback, recreated.id);
  await check("/Users/" + recreated.id, "DELETE", 204);
  const wrongModeFile = join(tokenDirectory, "verified-wrong-mode");
  await assert.rejects(
    manage("rotate", source, fixtureOidcIssuer.issuer, 2, "sub", wrongModeFile),
    { message: "Source or generation mismatch." },
  );
  await tokenFromFile(wrongModeFile);
  const verifiedFile = join(tokenDirectory, "verified-rotated");
  assert.equal(await manage("rotate", source, fixtureOidcIssuer.issuer, 3, "sub", verifiedFile), 4);
  const utilityRotated = await readConfiguration();
  assert.equal(utilityRotated.version, 6);
  assert.equal(utilityRotated.enabled, true);
  assert.deepEqual(utilityRotated.token, { active: true, generation: 4 });
  await check("/Users", "GET", 401);
  injectedToken = await tokenFromFile(verifiedFile);
  await injectScim("/Users", "GET", 200);
  await mutate("token/revoke", 5, 409);
  const revoked = (await mutate("token/revoke", 6, 200, serviceHeaders)).status;
  assert.equal(revoked.version, 7);
  assert.deepEqual(revoked.token, { active: false, generation: 5 });
  // Revoking the bearer leaves SCIM enabled and cannot reopen OIDC enrollment.
  const enroll = () =>
    login("new-enrollment", { email: "after-disable@example.test", name: "New User" });
  assert.match((await enroll()).callback.headers.location, /authError=/);
  assert.equal(
    (await pool.query("SELECT 1 FROM occ.account WHERE account_id='new-enrollment'")).rowCount,
    0,
  );
  for (const discovery of [
    "/ServiceProviderConfig",
    "/ResourceTypes",
    "/ResourceTypes/User",
    "/Schemas",
    "/Schemas/" + core,
  ]) {
    await injectScim(discovery, "GET", 401);
  }
  for (const [method, url, body] of [
    ["GET", "/Users"],
    ["GET", path],
    ["POST", "/Users", profile],
    ["PUT", path, profile],
    ["PATCH", path, patch(true)],
    ["DELETE", path],
  ] as const) {
    await injectScim(url, method, 401, body);
  }
  const reissued = await mutate("token/issue", 7);
  assert.equal(reissued.status.version, 8);
  assert.deepEqual(reissued.status.token, { active: true, generation: 6 });

  token = reissued.bearer;
  provisioningTokens.push(token);
  await check("/Users", "GET", 200);
  const rotatedAgain = await mutate("token/rotate", 8, 200, serviceHeaders);
  provisioningTokens.push(rotatedAgain.bearer);
  await check("/Users", "GET", 401);
  token = rotatedAgain.bearer;
  await check("/Users", "GET", 200);
  await check("/Users", "POST", 201, {
    userName: "inactive@example.test",
    externalId: "inactive",
    active: false,
  });
  const disabledSource = (await mutate("disable", 9)).status;
  let verifiedVersion = disabledSource.version;
  await t.test(
    "recovery transfer serializes with enable and disabling SCIM resumes configured enrollment",
    async () => {
      const transfer = async (
        headers: Record<string, string>,
        from: { id: string },
        to: { id: string },
      ) =>
        app.inject({
          method: "POST",
          url: "/api/auth/recovery",
          headers,
          payload: {
            userId: to.id,
            expectedCurrentUserId: from.id,
            expectedVersion: (await readAccount(app, headers, to.id)).version,
          },
        });
      const other = accounts.successor;
      assert.equal((await transfer(recovery, admin, other)).statusCode, 200);
      assert.equal((await transfer(await passwordHeaders(other), other, admin)).statusCode, 200);
      const current = await passwordHeaders(admin);
      // Queue both transactions on the recovery fence. Either serial order is valid.
      const gate = await pool.connect();
      let competing;
      try {
        await gate.query("BEGIN");
        const {
          rows: [{ pid }],
        } = await gate.query(
          "SELECT pg_backend_pid() pid,pg_advisory_xact_lock(1868785005,hashtext($1))",
          [installation],
        );
        competing = Promise.all([
          transfer(current, admin, other),
          administer("enable", verifiedVersion, serviceHeaders),
        ]);
        await waitForBlockers(pid, 2);
      } finally {
        await gate.query("ROLLBACK");
        gate.release();
      }
      const [moved, start] = await competing;
      assert.equal(start.statusCode, 200);
      assert.ok([200, 409].includes(moved.statusCode));
      const holder = moved.statusCode === 200 ? other : admin;
      const target = moved.statusCode === 200 ? admin : other;
      const holderHeaders = await passwordHeaders(holder);
      assert.equal((await transfer(holderHeaders, holder, target)).statusCode, 409);
      assert.equal((await changeAccount(app, holderHeaders, holder.id, "disable")).statusCode, 409);
      verifiedVersion = start.json().data.status.version;
      verifiedVersion = (await mutate("disable", verifiedVersion, 200, serviceHeaders)).status
        .version;
      if (holder === other) {
        assert.equal((await transfer(holderHeaders, other, admin)).statusCode, 200);
      }
      Object.assign(recovery, await passwordHeaders(admin));
      const { callback } = await enroll();
      assert.equal(callback.headers.location, "/console/");
      const session = await currentSession(
        app,
        cookieHeaderFromSetCookie(callback.headers["set-cookie"]),
      );
      assert.equal(await inEnrollmentGroup(session.user.id), true);
      // A new verified address cannot resurrect an inactive or retired directory identity.
      for (const denied of ["inactive", subject]) {
        const attempt = await login(denied, { email: "fresh@example.test", name: "New User" });
        assert.match(attempt.callback.headers.location, /authError=/);
      }
    },
  );
  await app.close();

  await t.test("reserved subject sources retain bound and unlinked identity meanings", async () => {
    const reservedSource = "reserved-directory";
    app = await compose({
      ...oidcUpgradeSettings(admin.id),
      OCC_SCIM_SOURCE: reservedSource,
      OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
    });
    const initialFile = join(tokenDirectory, "reserved-initial");
    assert.equal(
      await manage("provision", reservedSource, fixtureOidcIssuer.issuer, 0, "sub", initialFile),
      1,
    );
    injectedToken = token;
    // A retained token for the same provider does not authorize a different selected source.
    await injectScim("/Users", "GET", 401);
    injectedToken = await tokenFromFile(initialFile);
    const initial = await readConfiguration();
    assert.equal(initial.sourceId, reservedSource);
    assert.equal(initial.providerId, provider);
    assert.equal(initial.version, 1);
    // Recovery follows the enabled directory when no source is selected. The first
    // directory's stale status has the same version as its replacement.
    assert.equal(initial.version, enabled.version);
    const unselected = await compose({
      ...oidcUpgradeSettings(admin.id),
      OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
    });
    try {
      const disable = (payload: object) =>
        unselected.inject({
          method: "POST",
          url: "/api/auth/scim/disable",
          headers: recovery,
          payload,
        });
      const stale = await disable({
        expectedSourceId: enabled.sourceId,
        expectedVersion: enabled.version,
      });
      assert.equal(stale.statusCode, 409);
      assert.equal((await disable({ expectedVersion: enabled.version })).statusCode, 400);
      assert.deepEqual(await readConfiguration(), initial);
    } finally {
      await unselected.close();
    }
    assert.deepEqual(initial.oidc.enrollment, { createAccount: false, assignGroups: false });
    assert.deepEqual(initial.token, { active: true, generation: 1 });

    const reservedSubject = "reserved-subject";
    const reservedEmail = "reserved@example.test";
    const reservedProfile = {
      schemas: [core],
      userName: "reserved-user",
      externalId: reservedSubject,
      emails: [{ value: reservedEmail }],
    };
    const reserved = await injectScim("/Users", "POST", 201, reservedProfile);
    const reservedPath = "/Users/" + reserved.id;
    assert.deepEqual(
      (
        await pool.query(
          "SELECT d.directory_anchor,d.external_id,m.account_id,m.provider_id FROM occ.scim_users d JOIN occ.account m ON m.id=d.method_id WHERE d.user_id=$1",
          [reserved.id],
        )
      ).rows,
      [
        {
          directory_anchor: reservedSubject,
          external_id: reservedSubject,
          account_id: reservedSubject,
          provider_id: provider,
        },
      ],
    );
    await assertConsoleSignIn(app, (await oidcLogin(reservedSubject)).callback, reserved.id);
    assert.equal(oidc.authorizations.at(-1)?.scope, "openid");
    await injectScim(reservedPath, "PATCH", 200, replace("externalId", "reserved-metadata"));
    assert.match(
      (await oidcLogin("reserved-metadata", { email: reservedEmail, email_verified: true }))
        .callback.headers.location,
      /authError=/,
    );
    assert.deepEqual(
      (
        await pool.query(
          "SELECT directory_anchor,external_id FROM occ.scim_users WHERE user_id=$1",
          [reserved.id],
        )
      ).rows,
      [{ directory_anchor: reservedSubject, external_id: "reserved-metadata" }],
    );

    const pendingEmail = "reserved-unlinked@example.test";
    const pendingSubject = "reserved-unlinked-subject";
    const pending = await injectScim("/Users", "POST", 201, {
      userName: "reserved-unlinked",
      emails: [{ value: pendingEmail }],
    });
    const pendingPath = "/Users/" + pending.id;
    assert.equal(pending.externalId, undefined);
    assert.deepEqual(
      (
        await pool.query("SELECT method_id,directory_anchor FROM occ.scim_users WHERE user_id=$1", [
          pending.id,
        ])
      ).rows,
      [{ method_id: null, directory_anchor: null }],
    );
    assert.match(
      (await oidcLogin(pendingSubject, { email: pendingEmail, email_verified: true })).callback
        .headers.location,
      /authError=/,
    );
    await injectScim(pendingPath, "PATCH", 200, replace("externalId", pendingSubject));
    assert.match(
      (await oidcLogin(pendingSubject, { email: pendingEmail, email_verified: true })).callback
        .headers.location,
      /authError=/,
    );
    assert.deepEqual(
      (
        await pool.query(
          "SELECT method_id,directory_anchor,external_id FROM occ.scim_users WHERE user_id=$1",
          [pending.id],
        )
      ).rows,
      [{ method_id: null, directory_anchor: null, external_id: pendingSubject }],
    );
    assert.equal(
      (await pool.query("SELECT id FROM occ.account WHERE user_id=$1", [pending.id])).rowCount,
      0,
    );

    assert.equal(await manage("revoke", reservedSource, fixtureOidcIssuer.issuer, 1, "sub"), 2);
    await injectScim("/Users", "GET", 401);
    const revokedOnce = await readConfiguration();
    assert.equal(revokedOnce.version, 2);
    assert.equal(revokedOnce.enabled, true);
    assert.deepEqual(revokedOnce.token, { active: false, generation: 2 });
    assert.equal(await manage("revoke", reservedSource, fixtureOidcIssuer.issuer, 2, "sub"), 3);
    const revokedTwice = await readConfiguration();
    assert.equal(revokedTwice.version, 3);
    assert.deepEqual(revokedTwice.token, { active: false, generation: 3 });
    const rotatedFile = join(tokenDirectory, "reserved-rotated");
    assert.equal(
      await manage("rotate", reservedSource, fixtureOidcIssuer.issuer, 3, "sub", rotatedFile),
      4,
    );
    const rotated = await readConfiguration();
    assert.equal(rotated.version, 4);
    assert.equal(rotated.enabled, true);
    assert.deepEqual(rotated.token, { active: true, generation: 4 });
    injectedToken = await tokenFromFile(rotatedFile);
    await injectScim("/Users", "GET", 200);
    await injectScim(pendingPath, "DELETE", 204);
    await injectScim(reservedPath, "DELETE", 204);
    assert.match((await oidcLogin(reservedSubject)).callback.headers.location, /authError=/);
    const returned = await injectScim("/Users", "POST", 201, reservedProfile);
    assert.notEqual(returned.id, reserved.id);
    await assertConsoleSignIn(app, (await oidcLogin(reservedSubject)).callback, returned.id);
    await mutate("disable", rotated);
    // This provider has no enrollment policy. Disabling SCIM cannot opt it in.
    const unknown = await login("unenrolled", { email: "unknown@example.test", name: "New User" });
    assert.match(unknown.callback.headers.location, /authError=/);
  });
  await app.close();

  await t.test("reserved object ID sources validate tenant and claim", async () => {
    const objectSource = "reserved-objects";
    const tid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const objectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const tenant = "https://login.microsoftonline.com/" + tid;
    const issuer = {
      issuer: tenant + "/v2.0",
      authorizationUrl: tenant + "/oauth2/v2.0/authorize",
      tokenUrl: tenant + "/oauth2/v2.0/token",
      jwksUrl: tenant + "/discovery/v2.0/keys",
    };
    const objectProvider = fakeOidc(t, {
      issuer,
      clientId,
      clientSecret: "synthetic-client-secret",
    });
    app = await compose(
      {
        ...oidcUpgradeSettings(admin.id, issuer),
        OCC_SCIM_SOURCE: objectSource,
        OCC_SCIM_ANCHOR: "oid",
        OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
      },
      ["staff", "members"],
    );
    const objectFile = join(tokenDirectory, "reserved-objects");
    assert.equal(await manage("provision", objectSource, issuer.issuer, 0, "oid", objectFile), 1);
    injectedToken = await tokenFromFile(objectFile);
    const objectProfile = {
      schemas: [core],
      userName: "reserved-object-user",
      externalId: objectId,
      emails: [{ value: "reserved-object@example.test" }],
    };
    await injectScim("/Users", "POST", 400, { ...objectProfile, externalId: "not-a-guid" });
    const created = await injectScim("/Users", "POST", 201, objectProfile);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT d.directory_anchor,m.account_id FROM occ.scim_users d JOIN occ.account m ON m.id=d.method_id WHERE d.user_id=$1",
          [created.id],
        )
      ).rows,
      [{ directory_anchor: objectId, account_id: objectId }],
    );
    const enter = (selectedSubject: string, claims: Record<string, unknown>, key = "published") =>
      oidcSignIn(
        app,
        consoleOrigin,
        objectProvider,
        { subject: selectedSubject, claims, key },
        address(),
      );
    await assertConsoleSignIn(
      app,
      (await enter("pairwise-sub", { tid, oid: objectId })).callback,
      created.id,
    );
    assert.equal(objectProvider.authorizations.at(-1)?.scope, "openid profile");
    for (const attempt of [
      await enter(objectId, { tid }),
      await enter(objectId, { tid, oid: "bad" }),
      await enter(objectId, { tid: objectId, oid: objectId }),
      await enter("pairwise-sub", { tid, oid: objectId }, "foreign"),
    ]) {
      assert.match(attempt.callback.headers.location, /authError=/);
    }
  });
  await t.test(
    "directory takeover cannot remove the last recovery administrator grant",
    async () => {
      // Simulate an installation whose recovery account administers it through a local group.
      const group = { displayName: "Recovery Team" };
      await operator.query("INSERT INTO occ.iam_groups(id,name) VALUES ('recovery_team',$1)", [
        group.displayName,
      ]);
      await operator.query(
        "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ('recovery_team',$1)",
        [recoveryPrincipal],
      );
      await operator.query(
        "UPDATE occ.iam_access_bindings SET identity_subject_id=NULL,group_subject_id='recovery_team' WHERE identity_subject_id=$1",
        [recoveryPrincipal],
      );
      const before = await readConfiguration();
      assert.equal(before.availability.available, true);
      const { status } = await mutate("groups/enable", before, 200, serviceHeaders);
      await injectScim("/Groups", "POST", 409, group);
      assert.equal((await injectScim("/Groups", "GET", 200)).totalResults, 0);
      assert.deepEqual(await readConfiguration(), status);
      // With an independent grant, normal takeover can remove even this local membership.
      await operator.query(
        "UPDATE occ.iam_access_bindings SET identity_subject_id=$1,group_subject_id=NULL WHERE group_subject_id='recovery_team'",
        [recoveryPrincipal],
      );
      await injectScim("/Groups", "POST", 201, group);
      assert.equal(
        (await pool.query("SELECT FROM occ.iam_group_memberships WHERE group_id='recovery_team'"))
          .rowCount,
        0,
      );
    },
  );
  await t.test("account creation audits only locally assigned default groups", async (subtest) => {
    for (const [displayName, assigned] of [
      ["staff", ["group_config_members"]],
      ["members", []],
    ] as const) {
      const group = await injectScim("/Groups", "POST", 201, { displayName });
      subtest.after(() => injectScim("/Groups/" + group.id, "DELETE", 204));
      const account = await createAccount(app, recovery, {
        email: `new-${displayName}@example.test`,
        password: randomUUID(),
      });
      const principalId = await accountPrincipalId(pool, account.id);
      const rows = await waitFor("account creation audit", async () => {
        const result = await pool.query(
          `SELECT details->'groupIds' AS audited,
                  ARRAY(SELECT group_id FROM occ.iam_group_memberships WHERE principal_id=$1) AS assigned
           FROM occ.audit_events
           WHERE action='openclaw.auth.accounts.create' AND details->>'principalId'=$1`,
          [principalId],
        );
        return result.rows.length > 0 ? result.rows : undefined;
      });
      assert.deepEqual(rows, [{ assigned, audited: assigned.length === 0 ? null : assigned }]);
    }
  });
  const disabled = await mutate("groups/disable", await readConfiguration(), 200, serviceHeaders);
  await mutate("disable", disabled.status);
  await app.close();

  await t.test(
    "unselected retained sources do not block ordinary attached OIDC login",
    async () => {
      app = await compose({
        ...oidcUpgradeSettings(admin.id),
        OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
      });
      const unselected = await readConfiguration();
      assert.equal(unselected.configured, false);
      assert.equal(unselected.sourceId, null);
      assert.deepEqual(unselected.availability, { available: false, reason: "missing_source" });
      const ordinary = await oidcLogin("manual-sub");
      await assertConsoleSignIn(app, ordinary.callback, returningUserId);
      assert.equal(oidc.authorizations.at(-1)?.scope, "openid");
    },
  );
  await app.close();

  const replacementIssuer = {
    issuer: "https://replacement.example.test",
    authorizationUrl: "https://replacement.example.test/authorize",
    tokenUrl: "https://replacement.example.test/token",
    jwksUrl: "https://replacement.example.test/keys",
  };
  app = await compose({
    ...oidcUpgradeSettings(admin.id, replacementIssuer),
    OCC_SCIM_SOURCE: source,
    OCC_SCIM_ANCHOR: "sub",
    OCC_AUTH_OIDC_SCOPES: "openid email",
    OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
  });
  const mismatch = await readConfiguration();
  assert.equal(mismatch.sourceId, source);
  assert.equal(mismatch.providerId, provider);
  assert.equal(mismatch.oidc.issuer, replacementIssuer.issuer);
  assert.equal(mismatch.version, verifiedVersion);
  assert.deepEqual(mismatch.token, { active: false, generation: 8 });
  assert.deepEqual(mismatch.availability, { available: false, reason: "provider_mismatch" });
  await mutate("token/rotate", mismatch.version, 409);
  assert.equal((await passwordSignIn(app, consoleOrigin, admin, address())).statusCode, 200);
  await mutate("enable", mismatch.version, 409);
  const events = (await state.transact((u) => u.audit.list())).filter((e) =>
    e.action.startsWith("authentication.scim."),
  );
  for (const action of [
    "configuration.enable",
    "configuration.disable",
    "configuration.issue",
    "configuration.rotate",
    "configuration.revoke",
    "source.provision",
    "source.rotate",
    "source.revoke",
    "create",
    "update",
    "delete",
  ]) {
    assert.ok(
      events.some((e) => e.action === "authentication.scim." + action),
      action,
    );
  }
  for (const sensitive of [email, subject, ...provisioningTokens]) {
    assert.equal(JSON.stringify(events).includes(sensitive), false);
  }
});
