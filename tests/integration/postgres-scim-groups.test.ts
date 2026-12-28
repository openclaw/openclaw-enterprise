import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import type { InstallationIAMConfiguration } from "../../packages/occ/src/index.ts";
import { betterAuthIssuer } from "../../apps/controller/src/auth/configuration.ts";
import { PostgresScimGroups } from "../../packages/occ/src/state/scim-groups.ts";
import { PostgresScimUsers } from "../../packages/occ/src/state/scim-users.ts";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { waitFor } from "../helpers/wait-for.ts";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  assertConsoleSignIn,
  clientAddresses,
  consoleOrigin,
  currentSession,
  oidcSignIn,
  oidcUpgradeSettings,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";

const userSchema = "urn:ietf:params:scim:schemas:core:2.0:User";
const groupSchema = "urn:ietf:params:scim:schemas:core:2.0:Group";
const patchSchema = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const legacyGroupSchema =
  "http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group";
const groupExtension = "urn:ietf:params:scim:schemas:extension:Microsoft:Entra:2.0:Group";

interface Result {
  status: number;
  body: unknown;
}

interface Group {
  id: string;
  schemas: string[];
  displayName: string;
  externalId?: string;
  members: { value: string; $ref: string; type: string }[];
  meta: { resourceType: string; lastModified: string; location: string };
}

interface ConfigurationResult {
  status: {
    baseUrl: string;
    enabled: boolean;
    capabilities: { groups: boolean };
    version: number;
    sourceId: string | null;
    providerId: string | null;
  };
  bearer?: string;
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function group(result: Result, status = 200): Group {
  assert.equal(result.status, status);
  const body = object(result.body);
  assert.equal(typeof body.id, "string");
  assert.equal(typeof body.displayName, "string");
  assert.ok(Array.isArray(body.schemas) && body.schemas.includes(groupSchema));
  assert.ok(Array.isArray(body.members));
  for (const member of body.members) {
    assert.equal(typeof object(member).value, "string");
  }
  assert.equal(object(body.meta).resourceType, "Group");
  return body as unknown as Group;
}

function memberIds(value: Group): string[] {
  return value.members.map((member) => member.value).sort();
}

function groupInput(displayName: string, members: readonly string[] = [], externalId?: string) {
  return {
    schemas: [groupSchema],
    displayName,
    ...(externalId === undefined ? {} : { externalId }),
    members: members.map((value) => ({ value })),
  };
}

function patch(operations: Record<string, unknown>[]) {
  return { schemas: [patchSchema], Operations: operations };
}

async function settled<const Values extends readonly unknown[]>(operations: {
  [Index in keyof Values]: Promise<Values[Index]>;
}): Promise<Values> {
  const results = await Promise.allSettled(operations);
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length === 1 && errors[0] instanceof Error) {
    throw errors[0];
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Concurrent directory test operations failed.");
  }
  return results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  ) as unknown as Values;
}

test(
  "SCIM Groups own source memberships and preserve native IAM",
  { ...requiresPostgres, timeout: 600_000 },
  async (t) => {
    let app: SignInApp | undefined;
    const fixture = await preparePostgresSignInInstallation(t, () => [app], {
      oidc: true,
      email: "recovery@example.test",
      password: "test-recovery-password",
      secrets: {
        "occ-auth/secret": "synthetic-directory-auth-secret-at-least-32-bytes",
        "occ-oidc-login/client-id": "directory-client",
        "occ-oidc-login/client-secret": "synthetic-client-secret",
      },
    });
    const address = clientAddresses();
    const { admin, accounts, roles } = await fixture.onboard({
      remoteAddress: address(),
      accounts: { native: { email: "native-user@example.test" } },
    });
    const native = "group_config_members";
    const advertised = "https://directory.example.test/scim/v2";
    const settings = {
      ...oidcUpgradeSettings(admin.id),
      OCC_SCIM_BASE_URL: advertised,
      OCC_SCIM_SOURCE: "group-directory",
      OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
    };
    const iamConfiguration = { defaultUserGroups: ["members"], roles: [], roleBindings: [] };
    const server = (app = await fixture.composeApp(settings, { iamConfiguration }));
    const administrator = await signedInHeaders(server, consoleOrigin, admin, address());
    const endpoint = await server.listen({ host: "127.0.0.1", port: 0 });
    let base = endpoint + "/scim/v2";
    const installation = await fixture.state.loadInstallation();
    assert.ok(installation);

    let expectedVersion = 0;
    async function administer(operation: string): Promise<ConfigurationResult> {
      assert.ok(app);
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/scim/" + operation,
        headers: administrator,
        payload: { expectedVersion },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      const result = response.json<{ data: ConfigurationResult }>().data;
      expectedVersion = result.status.version;
      return result;
    }

    const enabled = await administer("enable");
    assert.equal(enabled.status.baseUrl, advertised);
    assert.ok(typeof enabled.status.sourceId === "string");
    assert.ok(typeof enabled.status.providerId === "string");
    const sourceId = enabled.status.sourceId;
    const providerId = enabled.status.providerId;
    const issued = await administer("token/issue");
    assert.ok(typeof issued.bearer === "string");
    let token = issued.bearer;

    async function enableGroupsAndIssueToken() {
      await administer("groups/enable");
      const renewed = await administer("token/issue");
      assert.ok(renewed.bearer);
      token = renewed.bearer;
    }

    await t.test("one peer shares SCIM admission across routes and bearers", async (t) => {
      const remoteAddress = address();
      const url = "/scim/v2/Schemas";
      const now = performance.now();
      t.mock.method(performance, "now", () => now);
      for (let i = 0; i < 1000; i++) {
        const response = await server.inject({ url, remoteAddress });
        assert.equal(response.statusCode, 401);
      }
      const headers = { authorization: "Bearer " + token, "x-forwarded-for": address() };
      for (const path of ["Users", "users", "Groups", "groups", "unknown"]) {
        const response = await server.inject({
          method: "POST",
          url: "/scim/v2/" + path,
          remoteAddress,
          headers,
        });
        assert.equal(response.statusCode, 429);
        assert.equal(String(response.headers["retry-after"]), "1");
        assert.equal(response.headers["cache-control"], "no-store");
        assert.deepEqual(response.json().schemas, ["urn:ietf:params:scim:api:messages:2.0:Error"]);
      }
      const other = await server.inject({ url, remoteAddress: address(), headers });
      assert.equal(other.statusCode, 200);
    });

    async function request(
      path: string,
      method = "GET",
      body?: Record<string, unknown>,
      externalIdHeader?: string,
    ): Promise<Result> {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const response = await fetch(base + path, {
        method,
        headers: {
          authorization: "Bearer " + token,
          "x-forwarded-host": "untrusted.example.test",
          ...(externalIdHeader === undefined ? {} : { "x-occ-scim-external-id": externalIdHeader }),
          ...(method === "DELETE" ? { "content-type": "application/json" } : {}),
          ...(payload === undefined ? {} : { "content-type": "application/scim+json" }),
        },
        ...(payload === undefined ? {} : { body: payload }),
        signal: AbortSignal.timeout(15_000),
      });
      assert.equal(response.headers.get("cache-control"), "no-store");
      if (response.status === 204) {
        return { status: response.status, body: undefined };
      }
      assert.match(response.headers.get("content-type") ?? "", /^application\/scim\+json/);
      const resource: unknown = await response.json();
      if (response.status === 201) {
        const location = advertised + path + "/" + object(resource).id;
        assert.equal(response.headers.get("location"), location);
        assert.equal(object(object(resource).meta).location, location);
      }
      return { status: response.status, body: resource };
    }

    function userInput(name: string) {
      return {
        schemas: [userSchema],
        userName: name,
        externalId: name + "-external",
        displayName: "Directory " + name,
        emails: [{ value: name + "@example.test", type: "work", primary: true }],
        active: true,
      };
    }

    async function createUser(name: string): Promise<string> {
      const response = await request("/Users", "POST", userInput(name));
      assert.equal(response.status, 201);
      const id = object(response.body).id;
      assert.ok(typeof id === "string");
      return id;
    }

    async function readGroup(id: string): Promise<Group> {
      return group(await request("/Groups/" + id));
    }

    async function nativeIAM() {
      const [groups, memberships, bindings] = await settled([
        fixture.pool.query("SELECT * FROM occ.iam_groups ORDER BY id"),
        fixture.pool.query(
          "SELECT * FROM occ.iam_group_memberships ORDER BY group_id,principal_id",
        ),
        fixture.pool.query("SELECT * FROM occ.iam_access_bindings ORDER BY id"),
      ]);
      return { groups: groups.rows, memberships: memberships.rows, bindings: bindings.rows };
    }

    async function persistedGroup(id: string): Promise<{ member_count: number; deleted: boolean }> {
      const result = await fixture.pool.query(
        "SELECT member_count,deleted FROM occ.scim_groups WHERE group_id=$1",
        [id],
      );
      assert.equal(result.rows.length, 1);
      return result.rows[0] as { member_count: number; deleted: boolean };
    }

    const discovery = await request("/ServiceProviderConfig");
    assert.equal(
      object(object(discovery.body).meta).location,
      advertised + "/ServiceProviderConfig",
    );
    const first = await createUser("group-small-first");
    const second = await createUser("group-small-second");
    const inactive = await createUser("group-small-inactive");
    const groupPaths = [
      "/Groups",
      "/groups/id",
      "/ResourceTypes/Group",
      "/Schemas/" + groupSchema,
      "/Schemas/" + groupExtension,
    ];
    assert.equal(issued.status.capabilities.groups, false);
    for (const path of groupPaths) {
      assert.equal((await request(path)).status, 404);
    }
    assert.equal((await request("/groups", "POST", {})).status, 404);
    assert.equal(object((await request("/ResourceTypes")).body).totalResults, 1);
    assert.equal(object((await request("/Users/" + first)).body).groups, undefined);
    await administer("groups/enable");
    assert.equal((await request("/ResourceTypes/Group")).status, 200);

    await t.test("bulk additions after directory growth use bounded User lookups", async (t) => {
      const { state } = fixture;
      const installationId = installation.id;
      const users = new PostgresScimUsers(state, betterAuthIssuer(installationId));
      const groups = new PostgresScimGroups(state);
      // Keep one backend and count only its User reads during replacement.
      // The expanded directory stays uncommitted so autoanalyze cannot see it.
      await state.transactReadCommitted(async (unit) => {
        const query = (sql: string) => state.queryInTransaction(unit, sql);
        await query("SAVEPOINT roster");
        const context = { unit, installationId, sourceId, providerId, groupsEnabled: true };
        const members: string[] = [];
        const roster = {
          profile: { schemas: [groupSchema], displayName: "Growing team" },
          members,
        };
        async function enroll(total: number) {
          while (members.length < total) {
            const user = await users.create(context, userInput("growth-" + members.length));
            members.push(user.id);
          }
        }
        async function reads() {
          const {
            rows: [row],
          } = await query(
            `SELECT (seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS visits
              FROM pg_stat_xact_user_tables WHERE relid = 'occ.scim_users'::regclass`,
          );
          assert.ok(row && typeof row === "object" && "visits" in row);
          assert.ok(typeof row.visits === "number");
          return row.visits;
        }
        await enroll(8);
        const team = await groups.create(context, roster);
        await enroll(256);
        const before = await reads();
        const result = await groups.change(context, team.id, {
          update: () => ({ next: roster, suppliedExternalId: undefined, removalWithoutId: false }),
        });
        const visits = (await reads()) - before;
        assert.deepEqual(result?.members.map((m) => m.value).sort(), [...members].sort());
        t.diagnostic(`${visits} directory User reads for ${members.length} members`);
        // A provider scan per member reads about half the directory each time.
        assert.ok(
          visits > 0 && visits < members.length * 64,
          `${members.length} members required ${visits} User reads`,
        );
        await query("ROLLBACK TO SAVEPOINT roster");
      });
    });

    await t.test(
      "directory membership governs access across group deletion and OIDC sign-ins",
      async (subtest) => {
        await fixture.pool.query(
          `INSERT INTO occ.iam_access_bindings(id,group_subject_id,role_id,resource_kind,resource_id)
         VALUES ('binding_group_fixture',$1,$2,'installation',$3)`,
          [native, roles.reader.id, installation.id],
        );
        async function signIn() {
          const login = await oidcSignIn(
            server,
            consoleOrigin,
            fixture.oidc,
            { subject: "group-small-first-external" },
            address(),
          );
          const cookie = await assertConsoleSignIn(server, login.callback, first);
          const session = await currentSession(server, cookie);
          return { cookie, origin: consoleOrigin, "x-occ-session-key": session.sessionKey };
        }
        let headers = await signIn();
        const permission = async (sessionHeaders = headers) =>
          (await server.inject({ url: "/installation", headers: sessionHeaders })).statusCode;
        // The default group initially grants access without a directory membership.
        assert.equal(await permission(), 200);
        const principalId = await accountPrincipalId(fixture.pool, first);
        const baseline = await nativeIAM();
        // An account created during takeover must not keep an omitted default.
        const [result, late] = await settled([
          request("/Groups", "POST", groupInput("  MeMbErS ", [second])),
          createUser("group-after-sync"),
        ]);
        const created = group(result, 201);
        const path = "/Groups/" + created.id;
        assert.equal(await permission(), 403);
        assert.deepEqual((await nativeIAM()).groups, baseline.groups);
        const latePrincipal = await accountPrincipalId(fixture.pool, late);
        assert.deepEqual(
          (
            await fixture.pool.query(
              "SELECT FROM occ.iam_group_memberships WHERE principal_id=$1",
              [latePrincipal],
            )
          ).rows,
          [],
        );
        await assert.rejects(
          fixture.pool.query(
            "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ($1,$2)",
            [native, principalId],
          ),
          { code: "55000" },
        );

        const change = patch([
          { op: "replace", path: "displayName", value: "New Name" },
          {
            op: "add",
            path: "members",
            value: [{ value: first }, { value: created.id, type: "Group" }],
          },
        ]);
        // Reject the audit insert only after the membership and group changes have run.
        async function rejectAudit(action: "update" | "delete", mutate: () => Promise<Result>) {
          const query = pg.Client.prototype.query;
          let rejected = false;
          const injected = subtest.mock.method(
            pg.Client.prototype,
            "query",
            function (this: pg.Client, sql: unknown, ...args: unknown[]) {
              if (
                typeof sql === "string" &&
                sql.includes("INSERT INTO occ.audit_events") &&
                Array.isArray(args[0]) &&
                args[0][4] === "authentication.scim.group." + action
              ) {
                rejected = true;
                args[0] = ["invalid-audit-id", ...args[0].slice(1)];
              }
              return Reflect.apply(query, this, [sql, ...args]);
            },
          );
          try {
            assert.equal((await mutate()).status, 503);
            assert.ok(rejected);
          } finally {
            injected.mock.restore();
          }
        }
        await rejectAudit("update", () => request(path, "PATCH", change));
        assert.deepEqual(await readGroup(created.id), created);
        assert.equal(await permission(), 403);
        assert.deepEqual(
          memberIds(group(await request(path, "PATCH", change))),
          [first, second].sort(),
        );
        assert.equal(await permission(), 200);
        assert.deepEqual(
          (await fixture.pool.query("SELECT name FROM occ.iam_groups WHERE id=$1", [native])).rows,
          [{ name: "New Name" }],
        );
        group(await request(path, "PUT", groupInput("New Name", [])));
        assert.equal(await permission(), 403);

        group(await request(path, "PUT", groupInput("New Name", [late])));
        assert.equal((await request("/Users/" + late, "DELETE")).status, 204);
        const reprovisioned = await createUser("group-after-sync");
        assert.notEqual(reprovisioned, late);
        const returningPrincipal = await accountPrincipalId(fixture.pool, reprovisioned);
        assert.notEqual(returningPrincipal, latePrincipal);
        const reconcile = patch([
          { op: "remove", path: 'members[value eq "' + late + '"]' },
          { op: "add", path: "members", value: [{ value: first }, { value: reprovisioned }] },
        ]);
        for (let attempt = 0; attempt < 2; attempt++) {
          assert.deepEqual(
            memberIds(group(await request(path, "PATCH", reconcile))),
            [first, reprovisioned].sort(),
          );
        }
        assert.equal(await permission(), 200);
        assert.equal((await request(path, "PUT", groupInput("New Name", [late]))).status, 400);
        // A directory Group owns only its own memberships. This local grant must survive.
        await fixture.pool.query("INSERT INTO occ.iam_groups(id,name) VALUES ('local','Local')");
        await fixture.pool.query(
          "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ('local',$1)",
          [returningPrincipal],
        );
        const current = await nativeIAM();
        assert.deepEqual(current.bindings, baseline.bindings);
        const concurrent = await signIn();
        assert.equal(await permission(concurrent), 200);

        // A failed deletion must roll back both memberships and the tombstone before retry.
        const beforeDelete = await readGroup(created.id);
        await rejectAudit("delete", () => request(path, "DELETE"));
        assert.deepEqual(await readGroup(created.id), beforeDelete);
        assert.deepEqual(await nativeIAM(), current);
        assert.equal(await permission(concurrent), 200);

        // Ping deletes populated Groups without first sending a membership update.
        assert.equal((await request(path, "DELETE")).status, 204);
        assert.equal((await request(path)).status, 404);
        assert.equal(await permission(), 403);
        assert.equal(await permission(concurrent), 403);
        assert.deepEqual(await nativeIAM(), {
          ...current,
          memberships: current.memberships.filter((row) => row.group_id !== native),
        });

        // Reactivation must neither restore the grant nor revive either session.
        for (const active of [false, true]) {
          const update = patch([{ op: "replace", path: "active", value: active }]);
          assert.equal((await request("/Users/" + first, "PATCH", update)).status, 200);
          assert.ok(!(await currentSession(server, headers.cookie))?.user);
          assert.ok(!(await currentSession(server, concurrent.cookie))?.user);
        }
        headers = await signIn();
        assert.equal(await permission(), 403);

        // User deletion also clears the independent local membership.
        assert.equal((await request("/Users/" + reprovisioned, "DELETE")).status, 204);
        assert.deepEqual(
          (
            await fixture.pool.query(
              "SELECT FROM occ.iam_group_memberships WHERE principal_id=$1",
              [returningPrincipal],
            )
          ).rows,
          [],
        );
        const takeover = () => request("/Groups", "POST", groupInput("NEW NAME"));
        const localGrant =
          "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ($1,$2) RETURNING pg_backend_pid() AS pid";
        const local = await fixture.pool.connect();
        try {
          // A snapshot taken while the Group was local must not admit writes after takeover.
          await local.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
          await local.query("SELECT pg_current_snapshot()");
          const empty = group(await takeover(), 201);
          await subtest.test("a stale writer cannot rejoin a directory Group", async () => {
            await assert.rejects(local.query(localGrant, [native, principalId]), { code: "55000" });
          });
          await local.query("ROLLBACK");
          assert.equal(await permission(), 403);
          assert.equal((await request("/Groups/" + empty.id, "DELETE")).status, 204);
          assert.equal(await permission(), 403);

          // A local grant already written but not yet committed must be withdrawn by first sync.
          await local.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          const grant = await local.query<{ pid: number }>(localGrant, [native, principalId]);
          const [claimed] = await settled([
            takeover(),
            subtest.test("takeover waits for an in-flight local grant", async () => {
              try {
                await waitForLockWaiter(fixture.pool, grant.rows[0]!.pid, "SCIM Group takeover");
              } finally {
                await local.query("COMMIT");
              }
            }),
          ]);
          const linked = group(claimed, 201);
          assert.deepEqual(linked.members, []);
          assert.equal(await permission(), 403);
          group(await request("/Groups/" + linked.id, "PUT", groupInput("NEW NAME")));
          assert.equal(await permission(), 403);
          assert.equal((await request("/Groups/" + linked.id, "DELETE")).status, 204);
        } finally {
          await local.query("ROLLBACK");
          local.release();
        }
        await fixture.pool.query(
          "INSERT INTO occ.iam_groups(id,name) VALUES ('team1','Ambiguous'),('team2','AMBIGUOUS')",
        );
        const beforeAmbiguous = await nativeIAM();
        assert.equal(
          (await request("/Groups", "POST", groupInput(" ambiguous ", [first]))).status,
          409,
        );
        assert.deepEqual(await nativeIAM(), beforeAmbiguous);
      },
    );
    const nativeBefore = await nativeIAM();

    await t.test("Ping group PUT accepts only current directory users", async () => {
      const created = group(await request("/Groups", "POST", groupInput("Ping Team")), 201);
      const path = "/Groups/" + created.id;
      const replace = (member: Record<string, unknown>) =>
        request(path, "PUT", { ...groupInput(created.displayName), members: [member] });
      const saved = group(await replace({ value: first, type: "value" }));
      assert.deepEqual(saved.members, [
        { value: first, type: "User", $ref: advertised + "/Users/" + first },
      ]);
      for (const member of [
        { value: accounts.native.id, type: "value" },
        { value: created.id, type: "value" },
        { value: second, type: "value", $ref: advertised + "/Users/" + first },
        { value: second, type: "value", $ref: advertised + "/Groups/" + second },
        { value: second, type: "unknown" },
      ]) {
        const rejected = await replace(member);
        assert.equal(rejected.status, 400);
        assert.equal(object(rejected.body).scimType, "invalidValue");
      }
      assert.deepEqual(await readGroup(created.id), saved);
      assert.equal((await request(path, "DELETE")).status, 204);
    });

    await t.test("directory identifiers, projections, and source isolation", async () => {
      const created = group(
        await request("/Groups", "POST", {
          ...groupInput("Directory Team", [], "directory-team-external"),
          // An existing client can submit the Console URL. Responses use the advertised URL.
          members: [{ value: first, $ref: consoleOrigin + "/scim/v2/Users/" + first }],
          schemas: [groupSchema, legacyGroupSchema, groupExtension],
          [groupExtension]: {
            mailEnabled: false,
            mailNickname: "directory-team",
            securityEnabled: true,
          },
        }),
        201,
      );
      assert.ok(created.schemas.includes(legacyGroupSchema));
      assert.deepEqual(object(object(created)[groupExtension]), {
        mailEnabled: false,
        mailNickname: "directory-team",
        securityEnabled: true,
      });
      assert.deepEqual(memberIds(created), [first]);
      assert.equal(created.members[0]!.$ref, advertised + "/Users/" + first);

      for (const filter of [
        'displayName eq "directory team"',
        'externalId eq "directory-team-external"',
        'members.value eq "' + first + '"',
      ]) {
        const response = await request("/Groups?" + new URLSearchParams({ filter }));
        assert.equal(response.status, 200);
        const resources = object(response.body).Resources;
        assert.ok(Array.isArray(resources));
        assert.deepEqual(
          resources.map((resource) => object(resource).id),
          [created.id],
        );
      }
      const projected = await request(
        "/Groups/" +
          created.id +
          "?" +
          new URLSearchParams({
            attributes: "displayName,externalId",
            excludedAttributes: "members",
          }),
      );
      assert.equal(projected.status, 200);
      assert.equal(object(projected.body).displayName, created.displayName);
      assert.equal(object(projected.body).externalId, created.externalId);
      assert.equal(Object.hasOwn(object(projected.body), "members"), false);
      const listed = await request(
        "/Groups?" +
          new URLSearchParams({
            filter: 'displayName eq "Directory Team"',
            excludedAttributes: "members",
          }),
      );
      const listedResources = object(listed.body).Resources;
      assert.ok(Array.isArray(listedResources));
      assert.equal(Object.hasOwn(object(listedResources[0]), "members"), false);

      // The server owns both source scope and the membership counter at the storage boundary.
      await assert.rejects(
        fixture.pool.query(
          "INSERT INTO occ.scim_group_memberships(installation_id,source_id,provider_id,group_id,user_id) VALUES ($1,$2,$3,$4,$5)",
          [installation.id, randomUUID(), providerId, created.id, second],
        ),
        (error: unknown) => (error as { code?: string }).code === "23503",
      );
      await assert.rejects(
        fixture.pool.query("UPDATE occ.scim_groups SET member_count=0 WHERE group_id=$1", [
          created.id,
        ]),
        (error: unknown) => (error as { code?: string }).code === "42501",
      );
      await assert.rejects(
        fixture.pool.query(
          "INSERT INTO occ.scim_groups(installation_id,source_id,provider_id,group_id,profile,member_count) VALUES ($1,$2,$3,$4,$5::jsonb,1)",
          [
            installation.id,
            sourceId,
            providerId,
            randomUUID(),
            JSON.stringify({ schemas: [groupSchema], displayName: "Counter Override" }),
          ],
        ),
        (error: unknown) => (error as { code?: string }).code === "42501",
      );
      assert.deepEqual(await persistedGroup(created.id), { member_count: 1, deleted: false });

      const duplicate = await request("/Groups", "POST", groupInput("DIRECTORY TEAM"));
      assert.equal(duplicate.status, 409);
      assert.equal(object(duplicate.body).scimType, "uniqueness");
      const duplicateExternalId = await request(
        "/Groups",
        "POST",
        groupInput("Different Name", [], "directory-team-external"),
      );
      assert.equal(duplicateExternalId.status, 409);
      assert.equal(object(duplicateExternalId.body).scimType, "uniqueness");
      const other = group(await request("/Groups", "POST", groupInput("Other Team")), 201);
      const rename = await request(
        "/Groups/" + other.id,
        "PATCH",
        patch([{ op: "replace", path: "displayName", value: "directory team" }]),
      );
      assert.equal(rename.status, 409);
      assert.equal(object(rename.body).scimType, "uniqueness");
      assert.equal((await readGroup(other.id)).displayName, "Other Team");

      // Native users and Groups cannot be adopted as directory membership targets.
      for (const value of [accounts.native.id, other.id]) {
        const rejected = await request(
          "/Groups/" + created.id,
          "PATCH",
          patch([{ op: "add", path: "members", value: [{ value }] }]),
        );
        assert.equal(rejected.status, 400);
        assert.equal(object(rejected.body).scimType, "invalidValue");
      }
      const beforeInvalid = await readGroup(created.id);
      // A forwarded hostname cannot authorize a reference. The ID must match on either origin.
      for (const $ref of [
        "https://untrusted.example.test/scim/v2/Users/" + second,
        consoleOrigin + "/scim/v2/Users/" + first,
      ]) {
        const rejected = await request(
          "/Groups/" + created.id,
          "PATCH",
          patch([{ op: "add", path: "members", value: [{ value: second, $ref }] }]),
        );
        assert.equal(rejected.status, 400);
      }
      const invalidBatch = await request(
        "/Groups/" + created.id,
        "PATCH",
        patch([
          { op: "replace", path: "displayName", value: "Must Roll Back" },
          { op: "add", path: "members", value: [{ value: second }, { value: randomUUID() }] },
        ]),
      );
      assert.equal(invalidBatch.status, 400);
      const nonexistent = randomUUID();
      assert.equal(
        (
          await request(
            "/Groups/" + created.id,
            "PATCH",
            patch([
              { op: "add", path: "members", value: [{ value: nonexistent }] },
              { op: "remove", path: 'members[value eq "' + nonexistent + '"]' },
            ]),
          )
        ).status,
        400,
      );
      assert.deepEqual(await readGroup(created.id), beforeInvalid);

      const added = group(
        await request(
          "/groups/" + created.id,
          "PATCH",
          patch([
            {
              op: "Add",
              path: "members",
              value: [{ value: first }, { value: second, display: "Ignored alias" }],
            },
          ]),
        ),
      );
      assert.deepEqual(memberIds(added), [first, second].sort());
      const echoed = group(
        await request("/Groups/" + created.id, "PUT", {
          ...added,
          displayName: "Renamed Team",
        }),
      );
      assert.equal(echoed.id, created.id);
      assert.equal(echoed.displayName, "Renamed Team");
      const renamed = group(
        await request(
          "/Groups/" + created.id,
          "PATCH",
          patch([{ op: "replace", value: { id: created.id, displayName: "Final Team" } }]),
        ),
      );
      assert.equal(renamed.displayName, "Final Team");

      const removed = group(
        await request(
          "/Groups/" + created.id,
          "PATCH",
          patch([{ op: "remove", path: 'members[value eq "' + first + '"]' }]),
        ),
      );
      const absent = group(
        await request(
          "/Groups/" + created.id,
          "PATCH",
          patch([{ op: "Remove", path: "members", value: [{ value: first }] }]),
        ),
      );
      assert.deepEqual(absent, removed);

      assert.equal(
        (
          await request(
            "/Users/" + inactive,
            "PATCH",
            patch([{ op: "replace", path: "active", value: false }]),
          )
        ).status,
        200,
      );
      group(
        await request(
          "/Groups/" + created.id,
          "PATCH",
          patch([{ op: "add", path: "members", value: [{ value: inactive }] }]),
        ),
      );
      const user = await request("/Users/" + inactive);
      assert.equal(user.status, 200);
      const userBody = object(user.body);
      assert.equal(userBody.active, false);
      assert.equal((userBody.groups as { $ref: string }[])[0]!.$ref, created.meta.location);
      assert.deepEqual(
        (userBody.groups as { value: string }[]).map((item) => item.value),
        [created.id],
      );
      const replacedUser = await request("/Users/" + inactive, "PUT", {
        ...userBody,
        groups: [],
        title: "Directory Engineer",
      });
      assert.equal(replacedUser.status, 200);
      assert.deepEqual(
        (object(replacedUser.body).groups as { value: string }[]).map((item) => item.value),
        [created.id],
      );

      assert.equal((await request("/Users/" + second, "DELETE")).status, 204);
      assert.deepEqual(memberIds(await readGroup(created.id)), [inactive]);
      assert.deepEqual(await persistedGroup(created.id), { member_count: 1, deleted: false });
      assert.equal((await request("/Groups/" + created.id, "DELETE")).status, 204);
      assert.equal((await request("/Groups/" + created.id)).status, 404);
      assert.deepEqual(await persistedGroup(created.id), { member_count: 0, deleted: true });
      await assert.rejects(
        fixture.pool.query("UPDATE occ.scim_groups SET deleted=false WHERE group_id=$1", [
          created.id,
        ]),
        (error: unknown) => (error as { code?: string }).code === "23514",
      );
      const replacement = group(
        await request("/Groups", "POST", {
          ...groupInput("Final Team", [], "directory-team-external"),
          id: created.id,
        }),
        201,
      );
      assert.notEqual(replacement.id, created.id);
      assert.deepEqual(replacement.members, []);
      assert.equal((await request("/Groups/" + replacement.id, "DELETE")).status, 204);
      assert.equal((await request("/Groups/" + other.id, "DELETE")).status, 204);
    });

    await t.test(
      "bulk membership replacement and deletion respect the limit and revoke only the linked grants",
      async () => {
        // Claim the default group before enrollment so native memberships also start empty.
        const defaultGroup = nativeBefore.groups.find((row) => row.id === native);
        assert.ok(defaultGroup);
        const created = group(await request("/Groups", "POST", groupInput(defaultGroup.name)), 201);
        const largeUsers: string[] = [];
        for (let offset = 0; offset < 5001; offset += 16) {
          const size = Math.min(16, 5001 - offset);
          // Give each batch its own peer so setup never depends on the SCIM burst refill rate.
          const remoteAddress = address();
          const responses = await settled(
            Array.from({ length: size }, (_, index) =>
              server.inject({
                method: "POST",
                url: "/scim/v2/Users",
                remoteAddress,
                headers: {
                  authorization: "Bearer " + token,
                  "x-forwarded-host": "untrusted.example.test",
                  "content-type": "application/scim+json",
                },
                payload: userInput("group-bulk-" + (offset + index)),
                signal: AbortSignal.timeout(15_000),
              }),
            ),
          );
          for (const response of responses) {
            const status = response.statusCode;
            assert.equal(status, 201, `SCIM bulk User creation returned HTTP ${status}`);
            assert.ok(response.headers["cache-control"] === "no-store");
            assert.ok(/^application\/scim\+json/.test(String(response.headers["content-type"])));
            let body: unknown;
            try {
              body = response.json<unknown>();
            } catch {
              assert.fail(`SCIM bulk User creation returned invalid JSON (HTTP ${status})`);
            }
            const user = object(body);
            assert.ok(typeof user.id === "string");
            const location = advertised + "/Users/" + user.id;
            assert.ok(response.headers.location === location);
            assert.ok(object(user.meta).location === location);
            largeUsers.push(user.id);
          }
        }
        const payload = {
          ...groupInput("Large Team", largeUsers.slice(0, 5000)),
          members: largeUsers
            .slice(0, 5000)
            .map((value, index) => ({ value, display: "Member " + index })),
        };
        const payloadBytes = Buffer.byteLength(JSON.stringify(payload));
        assert.ok(payloadBytes > 65536 && payloadBytes <= 1024 * 1024);
        const path = "/Groups/" + created.id;
        // A first sync can cache the trigger's removal plan with zero changed rows.
        // Pin one application connection across that empty delete and a full withdrawal.
        const connection = await fixture.pool.connect();
        let replaced: Group;
        try {
          const remove = () =>
            connection.query("DELETE FROM occ.scim_group_memberships WHERE group_id=$1", [
              created.id,
            ]);
          assert.equal((await remove()).rowCount, 0);
          replaced = group(await request(path, "PUT", payload));
          await connection.query("BEGIN");
          await connection.query("SET LOCAL statement_timeout = '10s'");
          assert.equal((await remove()).rowCount, 5000);
          const remaining = await connection.query(
            "SELECT FROM occ.iam_group_memberships WHERE group_id=$1 LIMIT 1",
            [native],
          );
          assert.equal(remaining.rowCount, 0);
        } finally {
          await connection.query("ROLLBACK").finally(() => connection.release());
        }
        assert.deepEqual(memberIds(replaced), largeUsers.slice(0, 5000).sort());
        assert.deepEqual(memberIds(await readGroup(created.id)), largeUsers.slice(0, 5000).sort());
        assert.deepEqual(await persistedGroup(created.id), { member_count: 5000, deleted: false });
        const overflow = await request(
          "/Groups/" + created.id,
          "PUT",
          groupInput("Overflow Team", largeUsers),
        );
        assert.equal(overflow.status, 400);
        assert.equal(object(overflow.body).scimType, "invalidValue");
        assert.deepEqual(await readGroup(created.id), replaced);
        assert.deepEqual(await persistedGroup(created.id), { member_count: 5000, deleted: false });

        const removed = group(
          await request(
            "/Groups/" + created.id,
            "PATCH",
            patch(
              largeUsers
                .slice(0, 100)
                .map((value) => ({ op: "remove", path: 'members[value eq "' + value + '"]' })),
            ),
          ),
        );
        assert.equal(removed.members.length, 4900);
        const tooManyOperations = await request(
          "/Groups/" + created.id,
          "PATCH",
          patch(
            largeUsers
              .slice(0, 101)
              .map((value) => ({ op: "remove", path: 'members[value eq "' + value + '"]' })),
          ),
        );
        assert.equal(tooManyOperations.status, 400);
        assert.equal(object(tooManyOperations.body).scimType, "invalidSyntax");
        assert.deepEqual(await readGroup(created.id), removed);

        // An overlapping membership must survive the large group's revocation.
        const other = group(
          await request("/Groups", "POST", groupInput("Overlapping Team", [largeUsers[100]!])),
          201,
        );
        const before = await nativeIAM();
        assert.equal(before.memberships.filter((row) => row.group_id === native).length, 4900);
        assert.equal((await request(path, "DELETE")).status, 204);
        assert.equal((await request(path)).status, 404);
        assert.deepEqual(await persistedGroup(created.id), { member_count: 0, deleted: true });
        assert.equal(
          (
            await fixture.pool.query(
              "SELECT FROM occ.scim_group_memberships WHERE group_id=$1 LIMIT 1",
              [created.id],
            )
          ).rowCount,
          0,
        );
        assert.deepEqual(await nativeIAM(), {
          ...before,
          memberships: before.memberships.filter((row) => row.group_id !== native),
        });
        assert.deepEqual(await readGroup(other.id), other);
        assert.equal((await request("/Groups/" + other.id, "DELETE")).status, 204);
      },
    );

    await t.test(
      "concurrent replacement and deletion leave complete membership states",
      async () => {
        const users = await settled(
          Array.from({ length: 7 }, (_, index) => createUser("group-race-" + index)),
        );
        const left = users.slice(1, 4);
        const right = users.slice(4, 7);
        const replaced = group(
          await request("/Groups", "POST", groupInput("Concurrent Replacement")),
          201,
        );
        const [leftResult, rightResult] = await settled([
          request("/Groups/" + replaced.id, "PUT", groupInput("Concurrent Replacement", left)),
          request("/Groups/" + replaced.id, "PUT", groupInput("Concurrent Replacement", right)),
        ]);
        assert.deepEqual(memberIds(group(leftResult)), [...left].sort());
        assert.deepEqual(memberIds(group(rightResult)), [...right].sort());
        const finalMembers = memberIds(await readGroup(replaced.id));
        assert.ok(
          JSON.stringify(finalMembers) === JSON.stringify([...left].sort()) ||
            JSON.stringify(finalMembers) === JSON.stringify([...right].sort()),
        );
        assert.deepEqual(await persistedGroup(replaced.id), { member_count: 3, deleted: false });

        const deletingUser = users[0]!;
        const userRace = group(
          await request("/Groups", "POST", groupInput("User Deletion Race")),
          201,
        );
        const [userDeletion, addition] = await settled([
          request("/Users/" + deletingUser, "DELETE"),
          request(
            "/Groups/" + userRace.id,
            "PATCH",
            patch([{ op: "add", path: "members", value: [{ value: deletingUser }] }]),
          ),
        ]);
        assert.equal(userDeletion.status, 204);
        assert.ok(addition.status === 200 || addition.status === 400);
        assert.deepEqual((await readGroup(userRace.id)).members, []);
        assert.deepEqual(await persistedGroup(userRace.id), { member_count: 0, deleted: false });

        const groupRace = group(
          await request("/Groups", "POST", groupInput("Group Deletion Race")),
          201,
        );
        const [groupDeletion, groupAddition] = await settled([
          request("/Groups/" + groupRace.id, "DELETE"),
          request(
            "/Groups/" + groupRace.id,
            "PATCH",
            patch([{ op: "add", path: "members", value: [{ value: users[1] }] }]),
          ),
        ]);
        assert.equal(groupDeletion.status, 204);
        assert.ok(groupAddition.status === 200 || groupAddition.status === 404);
        assert.equal((await request("/Groups/" + groupRace.id)).status, 404);
        assert.deepEqual(await persistedGroup(groupRace.id), { member_count: 0, deleted: true });

        const duplicateCreates = await settled([
          request("/Groups", "POST", groupInput("Concurrent Unique Name")),
          request("/Groups", "POST", groupInput("CONCURRENT UNIQUE NAME")),
        ]);
        assert.deepEqual(duplicateCreates.map((result) => result.status).sort(), [201, 409]);
        const winner = group(
          duplicateCreates.find((result) => result.status === 201)!,
          201,
        );
        assert.equal((await request("/Groups/" + winner.id, "DELETE")).status, 204);

        // Disabling the shared source retains Group identity and edges for later reconciliation.
        const retained = await readGroup(replaced.id);
        await administer("groups/disable");
        assert.equal((await request("/Groups/" + replaced.id)).status, 404);
        await administer("groups/enable");
        assert.deepEqual(await readGroup(replaced.id), retained);
        await administer("disable");
        assert.equal((await request("/Groups/" + replaced.id)).status, 401);
        const reenabled = await administer("enable");
        assert.equal(reenabled.status.sourceId, sourceId);
        assert.equal(reenabled.status.capabilities.groups, false);
        for (const path of groupPaths) {
          assert.equal((await request(path)).status, 401);
        }
        await enableGroupsAndIssueToken();
        assert.deepEqual(await readGroup(replaced.id), retained);
        assert.equal((await request("/Groups/" + replaced.id, "DELETE")).status, 204);
        assert.equal((await request("/Groups/" + userRace.id, "DELETE")).status, 204);
      },
    );

    assert.deepEqual((await nativeIAM()).bindings, nativeBefore.bindings);

    await t.test(
      "the allowlist limits Group creation, renames and membership changes",
      async (scenario) => {
        const authorsGrant = {
          group: { scim: "Authors" },
          role: "reader",
          scope: { namespace: "default" },
        };
        const editorsGrant = {
          group: { scim: "Editors" },
          role: "reader",
          scope: "installation",
        } as const;
        function compose(
          allowlist:
            | (
                | string
                | {
                    displayName: string;
                    externalId: string;
                    allowRemovalsWithoutExternalId?: boolean;
                  }
              )[]
            | undefined,
          roleBindings: InstallationIAMConfiguration["roleBindings"] = [editorsGrant],
          ownerRole?: "reader",
          enrollment?: unknown,
        ) {
          return fixture.composeApp(
            {
              ...settings,
              ...(enrollment === undefined
                ? {}
                : { OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(enrollment) }),
              ...(allowlist === undefined
                ? {}
                : { OCC_SCIM_GROUP_ALLOWLIST: JSON.stringify(allowlist) }),
            },
            {
              iamConfiguration: {
                ...iamConfiguration,
                ...(ownerRole === undefined ? {} : { ownerRole }),
                roles: [
                  { id: "reader", permissions: ["namespace:read"] },
                  { id: "chat-operator", permissions: ["agent:operate", "agent:interact"] },
                ],
                roleBindings,
              },
            },
          );
        }

        async function restart(...policy: Parameters<typeof compose>) {
          await app?.close();
          app = await compose(...policy);
          base = (await app.listen({ host: "127.0.0.1", port: 0 })) + "/scim/v2";
          return app;
        }

        const externalId = "directory-editors/é+1";
        const renamed = { displayName: "Senior Editors", externalId };
        const create = (name: string, id?: string) =>
          request("/Groups", "POST", groupInput(name, [first], id));
        const rename = (value: string, id?: string) =>
          patch([
            ...(id ? [{ op: "replace", path: "externalId", value: id }] : []),
            { op: "replace", path: "displayName", value },
            { op: "replace", path: "members", value: [] },
          ]);
        const taken = { displayName: "Final Team", externalId };
        const localGroup = (await nativeIAM()).groups.find((row) => row.id === native);
        assert.ok(localGroup);
        const allowed = ["Editors", "Authors", localGroup.name, "Finance", taken, renamed];
        await restart(allowed, [authorsGrant]);
        async function signIn(subject: string, principalId: string) {
          assert.ok(app);
          const login = await oidcSignIn(app, consoleOrigin, fixture.oidc, { subject }, address());
          const cookie = await assertConsoleSignIn(app, login.callback, principalId);
          const session = await currentSession(app, cookie);
          return { cookie, origin: consoleOrigin, "x-occ-session-key": session.sessionKey };
        }
        const firstSession = await signIn("group-small-first-external", first);
        const namespace = (
          await fixture.pool.query<{ id: string }>(
            "SELECT id FROM occ.namespaces WHERE name='default'",
          )
        ).rows[0]!;
        async function readNamespace(headers = firstSession, id = namespace.id) {
          assert.ok(app);
          return (await app.inject({ url: "/namespaces/" + id, headers })).statusCode;
        }
        assert.equal(await readNamespace(), 403);
        // A configured Group and a detached directory Group both reserve their names.
        const before = await nativeIAM();
        const count = object((await request("/Groups")).body).totalResults;
        assert.equal((await create(localGroup.name)).status, 409);
        assert.equal((await create(taken.displayName, externalId)).status, 409);
        for (const input of [
          groupInput("Unlisted", [first], externalId),
          groupInput("editors"),
          groupInput(renamed.displayName),
          groupInput(renamed.displayName, [first], "other"),
        ]) {
          const denied = await request("/Groups", "POST", input);
          assert.equal(denied.status, 403);
          assert.match(String(object(denied.body).detail), /allowlist/);
        }
        assert.equal(object((await request("/Groups")).body).totalResults, count);
        assert.deepEqual(await nativeIAM(), before);
        await waitFor("a refused Group creation survives rollback in the audit log", async () => {
          const result = await fixture.pool.query(
            `SELECT id FROM occ.audit_events WHERE actor_id=$1 AND kind='authorization_denial'
           AND action='authentication.scim.group.create' AND outcome='denied' LIMIT 1`,
            ["scim:" + sourceId],
          );
          return result.rows[0];
        });

        // A concurrent local insert can win even when its spelling differs from the push.
        const local = await fixture.pool.connect();
        try {
          await local.query("BEGIN");
          const inserted = await local.query<{ pid: number }>(
            "INSERT INTO occ.iam_groups(id,name) VALUES ('local-finance',$1) RETURNING pg_backend_pid() AS pid",
            ["\u00a0FINANCE\u00a0"],
          );
          const [push] = await settled([
            create("Finance"),
            waitForLockWaiter(
              fixture.pool,
              inserted.rows[0]!.pid,
              "Group name reservation",
            ).finally(() => local.query("COMMIT")),
          ]);
          assert.equal(push.status, 409);
        } finally {
          await local.query("ROLLBACK");
          local.release();
        }

        // Some directories send only a display name on first push and full replacement.
        const authors = group(await create(" Authors "), 201);
        const authorsPath = "/Groups/" + authors.id;
        const lookup = await request('/Groups?filter=displayName eq "Authors"');
        assert.deepEqual(object(lookup.body).Resources, [authors]);
        // A directory can use this lookup to choose the recipient of a members-only PATCH.
        const other = await request('/Groups?filter=displayName eq "authors"');
        assert.deepEqual(object(other.body).Resources, []);
        const schema = object((await request("/Schemas/" + groupSchema)).body);
        assert.ok(Array.isArray(schema.attributes));
        assert.equal(schema.attributes.find((a) => a.name === "displayName").caseExact, true);
        await scenario.test("a configured SCIM grant takes effect on first sync", async () => {
          assert.equal(await readNamespace(), 200);
          group(await request(authorsPath, "PUT", groupInput("Authors")));
          assert.equal(await readNamespace(), 403);
          // PingFederate sends "value" for a direct User in a full replacement.
          const replacement = {
            ...groupInput("Authors"),
            members: [{ value: first, type: "value" }],
          };
          group(await request(authorsPath, "PUT", replacement));
          assert.equal(await readNamespace(), 200);
          const remove = patch([{ op: "remove", path: 'members[value eq "' + first + '"]' }]);
          group(await request(authorsPath, "PATCH", remove));
          assert.equal(await readNamespace(), 403);
          const add = patch([{ op: "add", path: "members", value: [{ value: first }] }]);
          group(await request(authorsPath, "PATCH", add));
          assert.equal(await readNamespace(), 200);
        });
        const linked = await readGroup(authors.id);
        assert.deepEqual(memberIds(linked), [first]);
        const synced = await nativeIAM();
        assert.equal((await request(authorsPath, "PATCH", rename("Editors"))).status, 403);
        assert.equal(
          (await request(authorsPath, "PUT", groupInput("Authors", [], "other"))).status,
          403,
        );
        assert.deepEqual(await readGroup(authors.id), linked);
        const authorsId = synced.groups.find((row) => row.name === "Authors")?.id;
        assert.ok(authorsId);
        assert.equal((await request(authorsPath, "DELETE", undefined, "other")).status, 403);
        assert.equal(await readNamespace(), 200);
        assert.equal((await request(authorsPath, "DELETE")).status, 204);
        assert.equal(await readNamespace(), 403);
        assert.equal((await create("Authors", "other")).status, 409);
        assert.deepEqual(await nativeIAM(), {
          ...synced,
          memberships: synced.memberships.filter((row) => row.group_id !== authorsId),
        });

        await scenario.test("User deactivation after rejected Group writes", async () => {
          const desk = "Help Desk";
          const grant = { ...authorsGrant, group: { scim: desk } };
          await restart([...allowed, desk], [authorsGrant, grant]);

          const leaver = await createUser("departing-author");
          const roster = groupInput(desk, [first, leaver]);
          const helpDesk = group(await request("/Groups", "POST", roster), 201);
          const session = await signIn("departing-author-external", leaver);

          // A connector can retry a deletion whose reply it missed, then try
          // to reuse the retired name or push a Group outside the allowlist.
          assert.equal((await request(authorsPath, "DELETE")).status, 404);
          assert.equal((await create("Authors", "new-source")).status, 409);
          assert.equal((await create("Unlisted")).status, 403);
          assert.equal(await readNamespace(session), 200);
          assert.equal(await readNamespace(firstSession), 200);

          const deactivate = patch([{ op: "replace", path: "active", value: false }]);
          const response = await request("/Users/" + leaver, "PATCH", deactivate);
          assert.equal(response.status, 200);
          assert.equal(await readNamespace(session), 401);
          assert.equal(await readNamespace(firstSession), 200);

          assert.equal((await request("/Groups/" + helpDesk.id, "DELETE")).status, 204);
          assert.equal(await readNamespace(firstSession), 403);
        });

        // Removing the grant leaves the detached Group intact and unavailable for adoption.
        await restart(allowed, []);
        assert.equal(await readNamespace(), 403);
        await restart(undefined, [authorsGrant]);
        assert.equal(await readNamespace(), 403);
        assert.equal((await create("Authors", "other")).status, 409);
        await restart(allowed, []);
        const editors = group(await create("Editors", externalId), 201);
        const path = "/Groups/" + editors.id;
        const editorsGroup = (await nativeIAM()).groups.find((row) => row.name === "Editors");
        assert.ok(editorsGroup);
        await scenario.test(
          "the first restart after the chat migration preserves effective grants",
          async () => {
            assert.equal(await readNamespace(), 403);
            // The default Group still has its configured ID after the earlier SCIM rename.
            assert.notEqual(localGroup.name, iamConfiguration.defaultUserGroups[0]);
            const before = await nativeIAM();
            await fixture.pool.query("UPDATE occ.installation SET agent_interact_pending = true");
            // Approving Editors would grant new access during the migration.
            await assert.rejects(restart(allowed), /startup IAM bindings differ/);
            async function expectPending(pending: boolean) {
              const result = await fixture.pool.query(
                "SELECT agent_interact_pending FROM occ.installation",
              );
              assert.deepEqual(result.rows, [{ agent_interact_pending: pending }]);
            }
            await expectPending(true);

            // Without approval, the same configuration cannot grant access.
            await restart([]);
            await expectPending(false);
            assert.equal(await readNamespace(), 403);
            assert.deepEqual(await nativeIAM(), before);
          },
        );
        await scenario.test(
          "a grant added after SCIM provisioning reaches existing members",
          async () => {
            assert.equal(await readNamespace(), 403);
            // A new binding must not reach a Group that no longer matches the approved directory ID.
            await restart([{ displayName: "Editors", externalId: "different" }]);
            assert.equal(await readNamespace(), 403);
            await restart(allowed);
            assert.equal(await readNamespace(), 200);
          },
        );
        const original = await nativeIAM();
        assert.equal((await request(path, "PUT", groupInput("Editors"))).status, 403);
        assert.equal((await request(path, "PUT", groupInput("Editors", [], "other"))).status, 403);
        assert.equal((await request(path, "PATCH", rename("Outside"))).status, 403);
        assert.equal((await request(path, "PATCH", rename("Authors"))).status, 403);
        assert.equal(
          (await request(path, "PATCH", rename(taken.displayName, externalId))).status,
          409,
        );
        assert.deepEqual(await readGroup(editors.id), editors);
        assert.deepEqual(await nativeIAM(), original);
        assert.equal((await request(path, "PATCH", rename(renamed.displayName))).status, 403);
        const approved = patch([{ op: "replace", value: renamed }]);
        const moved = group(await request(path, "PATCH", approved));
        assert.equal(moved.id, editors.id);
        assert.equal(moved.displayName, renamed.displayName);
        assert.deepEqual(memberIds(moved), [first]);
        const after = await nativeIAM();
        assert.deepEqual(
          after.groups.find((row) => row.id === editorsGroup.id),
          { ...editorsGroup, name: renamed.displayName },
        );
        assert.deepEqual(after.memberships, original.memberships);
        assert.deepEqual(after.bindings, original.bindings);
        await restart(allowed);
        assert.equal(await readNamespace(), 200);
        assert.equal((await create("Editors", "replacement")).status, 409);
        assert.deepEqual(await nativeIAM(), after);

        await scenario.test("another Group cannot rename into a reserved grant name", async () => {
          const replacement = { displayName: "Editors", externalId: "replacement" };
          await restart(["Writers", replacement, renamed]);
          const writers = group(await create("Writers", replacement.externalId), 201);
          const move = rename("Editors", replacement.externalId);
          assert.equal((await request("/Groups/" + writers.id, "PATCH", move)).status, 409);
          assert.deepEqual(await readGroup(writers.id), writers);
          await restart(undefined);
          assert.equal((await create("Editors", "another")).status, 409);
          assert.deepEqual(await readGroup(editors.id), moved);
        });

        await scenario.test(
          "a separately approved spelling cannot inherit a renamed Group's binding",
          async () => {
            const outsider = await createUser("lowercase-editors");
            const login = () => signIn("lowercase-editors-external", outsider);
            const held = await login();
            const push = (name: string) => request("/Groups", "POST", groupInput(name, [outsider]));

            await restart(["Editors", renamed]);
            assert.equal((await push("editors")).status, 403);
            await restart(["editors", "senior editors"]);
            assert.equal((await push("senior editors")).status, 409);
            const separate = group(await push("editors"), 201);

            await restart(["editors", renamed]);
            assert.equal(await readNamespace(), 200);
            assert.equal(await readNamespace(held), 403);
            assert.equal(await readNamespace(await login()), 403);
            assert.equal((await request("/Groups/" + separate.id, "DELETE")).status, 204);
          },
        );

        const clear = patch([{ op: "replace", path: "members", value: [] }]);
        await restart([{ ...renamed, externalId: "another-directory-group" }]);
        assert.equal(await readNamespace(), 200);
        assert.equal((await request(path, "PATCH", clear)).status, 403);
        // A removed name cannot be renamed back into scope, even with an approved destination.
        await restart([{ displayName: "Editors", externalId }]);
        assert.equal((await request(path, "PATCH", rename("Editors"))).status, 403);
        await restart([]);
        assert.equal((await request(path, "PATCH", clear)).status, 403);
        assert.equal((await request(path, "DELETE")).status, 403);
        assert.deepEqual(await readGroup(editors.id), moved);
        await restart([], []);
        assert.equal(await readNamespace(), 403);
        assert.deepEqual(await readGroup(editors.id), moved);
        const peer = await createUser("users-remain-enabled");

        await scenario.test("a pinned Group requires the source ID on each write", async () => {
          await restart([renamed]);
          const peerSession = await signIn("users-remain-enabled-external", peer);
          assert.equal(await readNamespace(), 200);
          assert.equal(await readNamespace(peerSession), 403);
          const before = await nativeIAM();
          const started = new Date();
          const replace = { op: "replace", path: "members", value: [{ value: peer }] };
          const confirm = { op: "replace", path: groupSchema + ":externalId", value: externalId };
          for (const changes of [
            [replace],
            [{ op: "remove", path: 'members[value eq "' + first + '"]' }],
            [{ op: "replace", value: { externalId: "other" } }, confirm, replace],
            [{ op: "remove", path: "externalId" }, confirm, replace],
          ]) {
            assert.equal((await request(path, "PATCH", patch(changes))).status, 403);
          }
          const remove = (id?: string) => request(path, "DELETE", undefined, id);
          assert.equal((await remove()).status, 403);
          assert.equal((await remove("other")).status, 403);
          assert.equal((await remove("bad%")).status, 400);
          assert.equal((await remove("one,two")).status, 400);
          assert.deepEqual(await nativeIAM(), before);
          assert.equal(await readNamespace(), 200);
          assert.equal(await readNamespace(peerSession), 403);
          await waitFor(
            "denied writes identify the affected SCIM Group after rollback",
            async () => {
              const { rows } = await fixture.pool.query(
                `SELECT DISTINCT action, details FROM occ.audit_events
               WHERE actor_id=$1 AND occurred_at >= $2 AND kind='authorization_denial'
                 AND outcome='denied' AND details->>'groupId'=$3 ORDER BY action`,
                ["scim:" + sourceId, started, editors.id],
              );
              if (rows.length < 2) {
                return undefined;
              }
              assert.deepEqual(
                rows.map((row) => row.action),
                ["authentication.scim.group.delete", "authentication.scim.group.update"],
              );
              assert.equal(JSON.stringify(rows).includes(externalId), false);
              return true;
            },
          );

          const byName = await request(
            '/Groups?filter=displayName eq "Senior Editors"&attributes=id,externalId',
          );
          assert.deepEqual(object(byName.body).Resources, [
            { id: editors.id, schemas: moved.schemas },
          ]);
          assert.equal((await readGroup(editors.id)).externalId, undefined);
          const byId = await request(
            "/Groups?filter=" + encodeURIComponent("externalId eq " + JSON.stringify(externalId)),
          );
          assert.deepEqual(object(byId.body).Resources, [moved]);

          group(await request(path, "PATCH", patch([confirm, replace])));
          assert.equal(await readNamespace(), 403);
          assert.equal(await readNamespace(peerSession), 200);
          const add = patch([{ op: "add", value: { members: [{ value: first }] } }]);
          assert.equal((await request(path, "PATCH", add)).status, 403);
          assert.equal(await readNamespace(), 403);
          group(await request(path, "PUT", groupInput(renamed.displayName, [first], externalId)));
          assert.equal(await readNamespace(), 200);
          assert.equal(await readNamespace(peerSession), 403);
          assert.equal((await remove(encodeURIComponent(externalId))).status, 204);
          assert.equal((await request(path)).status, 404);
          assert.equal(await readNamespace(), 403);
        });

        await scenario.test(
          "a trusted directory can only withdraw a pinned Group's grants without its source ID",
          async () => {
            const displayName = "On call";
            const externalId = "on-call-source";
            const pin = { displayName, externalId, allowRemovalsWithoutExternalId: true };
            const backup = "Backup";
            const grants = [displayName, backup].map((scim) => ({
              ...authorsGrant,
              group: { scim },
            }));
            await restart([pin, backup], grants);
            assert.equal((await create(displayName)).status, 403);
            const roster = groupInput(displayName, [first, peer], externalId);
            const team = group(await request("/Groups", "POST", roster), 201);
            const target = "/Groups/" + team.id;
            const backupTeam = group(
              await request("/Groups", "POST", groupInput(backup, [peer])),
              201,
            );
            const peerSession = await signIn("users-remain-enabled-external", peer);
            const access = async (expected: number) => {
              // Check both existing sessions before a fresh sign-in can affect access.
              assert.equal(await readNamespace(firstSession), expected);
              assert.equal(await readNamespace(peerSession), 200);
              assert.equal(
                await readNamespace(await signIn("group-small-first-external", first)),
                expected,
              );
            };
            await access(200);
            const remove = { op: "remove", path: 'members[value eq "' + first + '"]' };
            const restore = async () => {
              group(await request(target, "PUT", roster));
              assert.equal(await readNamespace(), 200);
            };

            // Okta can send the unchanged profile separately from the removal.
            const before = await readGroup(team.id);
            const echo = patch([{ op: "replace", value: { id: team.id, displayName } }]);
            assert.deepEqual(group(await request(target, "PATCH", echo)), before);
            assert.equal(before.externalId, undefined);
            await access(200);

            // Okta can repeat an add for people who are already members.
            const repeat = {
              op: "add",
              path: "members",
              value: [
                { value: first, display: "First" },
                { value: peer, display: "Peer" },
              ],
            };
            for (const operations of [[repeat], [repeat, remove]]) {
              assert.equal((await request(target, "PATCH", patch(operations))).status, 403);
              await access(200);
              assert.deepEqual(await readGroup(team.id), before);
            }
            const confirm = { op: "replace", path: "externalId", value: externalId };
            const confirmed = group(await request(target, "PATCH", patch([confirm, repeat])));
            assert.deepEqual(memberIds(confirmed), memberIds(before));

            // A retry must not reveal the ID for use in later grants.
            for (let i = 0; i < 2; i++) {
              const result = group(await request(target, "PATCH", patch([remove])));
              assert.deepEqual(memberIds(result), [peer]);
              assert.equal(result.externalId, undefined);
              await access(403);
            }
            const add = { op: "add", path: "members", value: [{ value: first }] };
            const wrong = { op: "replace", path: "externalId", value: "other" };
            for (const changes of [
              [add],
              [add, remove],
              [{ op: "replace", path: "members", value: [{ value: first }] }, remove],
              [
                { op: "remove", path: "externalId" },
                { op: "remove", path: "members" },
              ],
              [{ op: "replace", path: "members", value: null }],
              [wrong, confirm, { op: "remove", path: "members" }],
              [{ op: "replace", value: { displayName: backup, members: [] } }],
              [{ op: "replace", value: { members: [{ value: first }] } }],
            ]) {
              assert.equal((await request(target, "PATCH", patch(changes))).status, 403);
            }
            for (const body of [
              { displayName },
              { ...groupInput(displayName), externalId: null },
              groupInput(displayName, [], "other"),
              groupInput(displayName, [first]),
              { ...groupInput(displayName), [groupExtension]: { securityEnabled: true } },
            ]) {
              assert.equal((await request(target, "PUT", body)).status, 403);
            }
            assert.equal((await request(target, "PATCH", patch([remove]), "other")).status, 403);
            assert.deepEqual(memberIds(await readGroup(team.id)), [peer]);
            assert.equal(await readNamespace(), 403);

            // Ping sends the full roster, sometimes as two PATCH operations.
            await restore();
            const members = [{ value: peer, type: "value" }];
            const put = group(await request(target, "PUT", { displayName, id: team.id, members }));
            assert.equal(put.externalId, undefined);
            assert.deepEqual(memberIds(put), [peer]);
            await access(403);
            await restore();
            const clear = patch([
              { op: "replace", path: "displayName", value: displayName },
              { op: "replace", path: "members", value: [] },
            ]);
            assert.deepEqual(memberIds(group(await request(target, "PATCH", clear))), []);
            await access(403);
            await restore();

            await restart([{ ...pin, allowRemovalsWithoutExternalId: false }, backup], grants);
            assert.equal((await request(target, "PATCH", echo)).status, 403);
            assert.equal((await request(target, "PATCH", clear)).status, 403);
            assert.equal((await request(target, "DELETE")).status, 403);
            await restart([{ ...pin, externalId: "other" }, backup], grants);
            assert.equal((await request(target, "DELETE")).status, 403);
            assert.equal((await request(target, "PATCH", clear)).status, 403);
            await restart([pin, backup], grants);
            assert.equal((await request(target, "DELETE", { externalId: "other" })).status, 403);
            assert.equal((await request(target, "DELETE", undefined, "other")).status, 403);
            assert.equal((await request(target, "DELETE", undefined, "bad%")).status, 400);
            assert.equal((await request(target, "DELETE")).status, 204);
            await access(403);
            assert.equal((await request(target)).status, 404);
            assert.deepEqual(await readGroup(backupTeam.id), backupTeam);
            assert.equal((await create(displayName, externalId)).status, 409);
            const { rows } = await fixture.pool.query(
              `SELECT details FROM occ.audit_events WHERE actor_id=$1 AND outcome='success'
             AND details->>'groupId'=$2 AND details->>'externalIdOmitted'='true'`,
              ["scim:" + sourceId, team.id],
            );
            assert.deepEqual(
              rows.map(({ details }) => details.membersRemoved).sort(),
              [1, 1, 2, 2],
            );
            assert.ok(rows.every(({ details }) => details.membersAdded === 0));
            assert.equal(JSON.stringify(rows).includes(externalId), false);

            // The peer's remaining access comes from Backup.
            assert.equal((await request("/Groups/" + backupTeam.id, "DELETE")).status, 204);
            assert.equal(await readNamespace(peerSession), 403);
            assert.equal(
              await readNamespace(await signIn("users-remain-enabled-external", peer)),
              403,
            );
          },
        );

        // Pause Namespace creation at its first Reader Role grant.
        // Resume before awaiting its response, including on assertion failure.
        async function createDuringGroupChange(
          name: string,
          changeGroups: (creating: number, resume: () => Promise<unknown>) => Promise<void>,
        ) {
          assert.ok(app);
          const hold = await fixture.pool.connect();
          try {
            await hold.query("BEGIN");
            const { rows } = await hold.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid FROM occ.iam_roles WHERE namespace_id IS NULL AND name='reader' FOR UPDATE",
            );
            assert.equal(rows.length, 1);
            let resumed: Promise<unknown> | undefined;
            const resume = () => (resumed ??= hold.query("ROLLBACK"));
            const duringCreation = waitForLockWaiter(fixture.pool, rows[0]!.pid, name, {
              queryLike: "%INSERT INTO occ.iam_access_bindings%",
            }).then((creating) => changeGroups(creating, resume));
            const [response] = await settled([
              app.inject({
                method: "POST",
                url: "/namespaces",
                headers: administrator,
                payload: { name },
              }),
              duringCreation.finally(resume),
            ]);
            assert.equal(response.statusCode, 201);
            return response.json<{ data: { id: string } }>().data.id;
          } finally {
            hold.release(true);
          }
        }

        await scenario.test(
          "a pending Namespace grant delays deletion of its recipient Group only",
          async () => {
            const operators = "Operators";
            const analysts = "Analysts";
            const reports = "Reports";
            await restart(
              [operators, analysts],
              [
                { ...authorsGrant, group: { scim: operators } },
                { ...authorsGrant, group: { scim: analysts }, scope: { namespace: reports } },
              ],
            );
            const operatorGroup = group(await create(operators), 201);
            const analystGroup = group(await create(analysts), 201);
            assert.equal(await readNamespace(), 200);

            const id = await createDuringGroupChange(reports, async (creating, resume) => {
              assert.equal((await request("/Groups/" + operatorGroup.id, "DELETE")).status, 204);
              assert.equal(await readNamespace(), 403);

              const [removed] = await settled([
                request("/Groups/" + analystGroup.id, "DELETE"),
                waitForLockWaiter(fixture.pool, creating, "Analysts retirement").finally(resume),
              ]);
              assert.equal(removed.status, 204);
            });
            assert.equal(await readNamespace(firstSession, id), 403);
            const { groups, bindings } = await nativeIAM();
            const subject = groups.find((row) => row.name === analysts);
            assert.ok(subject);
            assert.ok(
              bindings.some(
                (row) => row.namespace_id === id && row.group_subject_id === subject.id,
              ),
            );
          },
        );

        await scenario.test("a Namespace grant and an approved rename both commit", async () => {
          const librarians = { displayName: "Librarians", externalId: "directory-library" };
          const staff = { ...librarians, displayName: "Library staff" };
          const scope = { namespace: "Library" };
          await restart(
            [librarians, staff],
            [{ ...authorsGrant, group: { scim: librarians.displayName }, scope }],
            "reader",
          );
          const recipient = group(await create(librarians.displayName, librarians.externalId), 201);
          const path = "/Groups/" + recipient.id;
          // The creator's Owner grant pauses before OCE resolves Librarians.
          const id = await createDuringGroupChange(scope.namespace, async (creating, resume) => {
            const [response] = await settled([
              request(path, "PATCH", patch([{ op: "replace", value: staff }])),
              waitForLockWaiter(fixture.pool, creating, "Librarians rename").finally(resume),
            ]);
            const renamedGroup = group(response);
            assert.equal(renamedGroup.id, recipient.id);
            assert.equal(renamedGroup.displayName, staff.displayName);
          });
          assert.equal(await readNamespace(firstSession, id), 200);
          assert.equal((await request(path, "DELETE", undefined, staff.externalId)).status, 204);
          assert.equal(await readNamespace(firstSession, id), 403);
        });

        await scenario.test(
          "OIDC enrollment cannot grant access through a deleted directory Group",
          async (t) => {
            const name = "Journalists";
            const grants = [{ ...authorsGrant, group: { scim: name } }];
            await restart([name], grants);
            const recipient = group(await create(name), 201);
            assert.equal(await readNamespace(), 200);
            const target = (await nativeIAM()).groups.find((row) => row.name === name);
            assert.ok(target);

            const enrollment = {
              admission: { groupsClaim: "groups", anyOf: ["staff"] },
              createAccount: { enabled: true, role: null },
            };
            const mapped = {
              ...enrollment,
              groupIds: [native],
              groupMappings: [{ claimValue: "news", groupIds: [target.id] }],
            };
            const fixed = { ...enrollment, groupIds: [native, target.id] };
            await restart([name], grants, undefined, mapped);
            assert.equal((await request("/Groups/" + recipient.id, "DELETE")).status, 204);
            assert.equal(await readNamespace(), 403);

            // With provisioning paused, the same provider can enroll new accounts.
            await administer("disable");
            t.after(async () => {
              await restart([name], grants);
              await administer("enable");
              await enableGroupsAndIssueToken();
            });

            async function enroll(subject: string) {
              assert.ok(app);
              const email = subject + "@example.test";
              const { callback } = await oidcSignIn(
                app,
                consoleOrigin,
                fixture.oidc,
                {
                  subject,
                  claims: { email, email_verified: true, groups: ["staff", "news"] },
                },
                address(),
              );
              assert.equal(callback.headers.location, "/console/");
              const cookie = cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
              const session = await currentSession(app, cookie);
              assert.equal(session.user.email, email);
              const headers = {
                cookie,
                origin: consoleOrigin,
                "x-occ-session-key": session.sessionKey,
              };
              return {
                headers,
                principal: await accountPrincipalId(fixture.pool, session.user.id),
              };
            }
            async function verifyAccess(headers: typeof firstSession) {
              assert.equal(await readNamespace(headers), 403);
              // The formerly adopted local Group still grants Installation read access.
              assert.ok(app);
              assert.equal((await app.inject({ url: "/installation", headers })).statusCode, 200);
            }

            async function checkEnrollment(subject: string) {
              assert.ok(
                (await nativeIAM()).bindings.some((row) => row.group_subject_id === target.id),
                "The deleted Group still has its Namespace binding",
              );
              const held = await enroll(subject);
              await verifyAccess(held.headers);

              // An earlier build could enroll this person into the Group after deletion.
              const edge = [target.id, held.principal];
              const seeded = await fixture.pool.query(
                "INSERT INTO occ.iam_group_memberships(group_id,principal_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
                edge,
              );
              assert.equal(seeded.rowCount, 1, "OIDC enrolled the account into the deleted Group");
              try {
                await verifyAccess(held.headers);
                await verifyAccess((await enroll(subject)).headers);
              } finally {
                await fixture.pool.query(
                  "DELETE FROM occ.iam_group_memberships WHERE group_id=$1 AND principal_id=$2",
                  edge,
                );
              }
            }

            await t.test("an unchanged mapping", () => checkEnrollment("mapped-reporter"));
            await t.test("a fixed assignment after removing the allowlist", async () => {
              await restart(undefined, grants, undefined, fixed);
              await checkEnrollment("staff-reporter");
            });
          },
        );

        await scenario.test("an adopted Group can lose its last configured grant", async () => {
          const name = "proofreaders";
          const unlinked = "reviewers";
          await restart(undefined, [
            { ...authorsGrant, group: name },
            { ...authorsGrant, group: unlinked },
          ]);
          const { groups } = await nativeIAM();
          const local = groups.find((row) => row.name === name);
          const unused = groups.find((row) => row.name === unlinked);
          assert.ok(local && unused);
          const path = "/Groups/" + group(await create(name), 201).id;
          const roster = group(await request(path, "PUT", groupInput("Proof desk", [first])));
          assert.equal(await readNamespace(), 200);

          // Apply the revocation on a new API replica. Check the next request
          // on the old replica before a fresh sign-in can change membership.
          const replica = await compose(undefined, []);
          try {
            await replica.ready();
            assert.equal(await readNamespace(), 403);
            const fresh = await signIn("group-small-first-external", first);
            assert.equal(await readNamespace(fresh), 403);
          } finally {
            await replica.close();
          }
          const revoked = await nativeIAM();
          assert.ok(revoked.groups.some((row) => row.id === local.id));
          assert.ok(!revoked.groups.some((row) => row.id === unused.id));
          assert.deepEqual(await readGroup(roster.id), roster);

          // A new selector for the same display name must still be pending.
          const selector = { scim: roster.displayName };
          await restart([selector.scim], [{ ...authorsGrant, group: selector }]);
          assert.equal(await readNamespace(), 403);
          assert.equal((await request(path, "DELETE")).status, 204);
          await restart(undefined, []);
          assert.ok(!(await nativeIAM()).groups.some((row) => row.id === local.id));
        });
      },
    );
  },
);
