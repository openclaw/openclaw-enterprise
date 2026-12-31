import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  ScimConfigurationStatus,
  ScimConfigurationMutationResult,
  ScimTokenResult,
} from "@openclaw-enterprise/contracts";
import { cookieHeaderFromSetCookie } from "../../packages/utils/src/index.ts";
import { qaGroupFromValues } from "./qa-scim-group-values.ts";
import { protectedText, registerQaSecret } from "./qa-secrets.ts";
import { selectQaMatrix, validateQaInputs } from "./qa-selection.mjs";

interface Resource {
  id: string;
  userName: string;
  displayName: string;
  active: boolean;
  members: { value: string }[];
  groups: { value: string }[];
  totalResults: number;
}

function id(resource: Resource): string {
  assert.ok(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(resource.id), "expected a SCIM ID");
  return resource.id;
}

export async function verifyQaScimStaging(): Promise<void> {
  const env = process.env;
  const selection = selectQaMatrix(env);
  assert.ok(selection.scimStaging, "explicit staging selection required");
  validateQaInputs(selection, env);
  const file = env.OCC_TEST_QA_SCIM_GROUP_VALUES_FILE;
  const pinned =
    file === undefined
      ? undefined
      : qaGroupFromValues(await protectedText(file, "QA Group values", { exactMode: 0o600 }));
  if (pinned) {
    registerQaSecret(pinned.externalId);
  }
  const origin = env.OCC_TEST_QA_SCIM_ORIGIN!;
  const headers = { origin, "content-type": "application/json" };
  const password = await protectedText(env.OCC_TEST_QA_SCIM_ADMIN_PASSWORD_FILE, "admin password", {
    exactMode: 0o600,
  });

  // Never follow a redirect, send an admin cookie to SCIM, or include a response body in failures.
  async function request(
    path: string,
    requestHeaders: Record<string, string>,
    method: string,
    expected: number,
    body?: object,
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: requestHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, expected, `${method} ${path} returned HTTP ${response.status}`);
    return response;
  }

  const login = await request("/api/auth/sign-in/email", headers, "POST", 200, {
    email: env.OCC_TEST_QA_SCIM_ADMIN_EMAIL,
    password,
  });
  const cookie = cookieHeaderFromSetCookie(login.headers.getSetCookie());
  assert.ok(cookie, "missing administrator session");
  registerQaSecret(cookie);
  async function admin<T>(path: string, body?: object): Promise<T> {
    const response = await request(path, { ...headers, cookie }, body ? "POST" : "GET", 200, body);
    // JSON parser errors can quote a partial credential from a truncated response.
    const result = await response.json().catch(() => assert.fail(`invalid JSON from ${path}`));
    return (result as { data: T }).data;
  }

  try {
    const installation = await admin<{ id: string }>("/installation");
    assert.ok(installation.id === env.OCC_TEST_QA_SCIM_INSTALLATION_ID, "wrong Installation");
    const config = "/api/auth/scim";
    const status = await admin<ScimConfigurationStatus>(config);
    assert.ok(
      status.sourceId === env.OCC_TEST_QA_SCIM_SOURCE &&
        status.providerId === env.OCC_TEST_QA_SCIM_PROVIDER_ID &&
        status.baseUrl === origin + "/scim/v2",
      "SCIM source, provider, or endpoint differs from the selected target",
    );
    assert.ok(
      status.availability.available &&
        status.enabled &&
        status.capabilities.groups &&
        status.token.active === false,
      "SCIM and Groups must already be enabled with no active bearer",
    );
    const issued = await admin<ScimTokenResult>(config + "/token/issue", {
      expectedVersion: status.version,
    });
    try {
      assert.ok(
        /^[A-Za-z0-9_-]{43}$/.test(issued.bearer) && issued.status.lastOperation === "issue",
        "missing token or audit receipt",
      );
      registerQaSecret(issued.bearer);
      await exerciseDirectory(issued.bearer);
    } finally {
      // Refuse to revoke another run's token if the source changed while this run was in flight.
      const { status: revoked } = await admin<ScimConfigurationMutationResult>(
        config + "/token/revoke",
        {
          expectedVersion: status.version + 1,
        },
      );
      assert.ok(
        revoked.lastOperation === "revoke" && !revoked.token.active,
        "missing revocation receipt",
      );
      await request("/scim/v2/Schemas", { authorization: "Bearer " + issued.bearer }, "GET", 401);
    }
  } finally {
    await request("/api/auth/sign-out", { ...headers, cookie }, "POST", 200, {});
  }

  async function exerciseDirectory(bearer: string) {
    const externalId = pinned?.externalId;
    const sourcePatch = externalId
      ? [{ op: "replace", path: "externalId", value: externalId }]
      : [];
    const scimHeaders = {
      authorization: "Bearer " + bearer,
      "content-type": "application/scim+json",
    };
    async function scim(path: string, method = "GET", expected = 200, body?: object) {
      const headers =
        externalId && method === "DELETE" && path.startsWith("Groups/")
          ? { ...scimHeaders, "X-OCC-SCIM-External-Id": externalId }
          : scimHeaders;
      const response = await request("/scim/v2/" + path, headers, method, expected, body);
      return (
        expected === 204
          ? {}
          : await response.json().catch(() => assert.fail(`invalid JSON from ${path}`))
      ) as Resource;
    }
    function groupProfile(displayName: string, members: { value: string; type?: "value" }[]) {
      return { displayName, members, externalId };
    }
    async function empty() {
      for (const kind of ["Users", "Groups"]) {
        assert.equal((await scim(kind + "?count=0")).totalResults, 0, `expected empty ${kind}`);
      }
    }
    await empty();
    const login = "scim-qa-" + randomUUID();
    const name = pinned?.displayName ?? login;
    const userName = login + "@example.test";
    const profile = { userName, externalId: randomUUID(), name: { formatted: "QA Tester" } };
    const user = await scim("Users", "POST", 201, profile);
    assert.ok(user.userName === userName, "unexpected user");
    const userPath = "Users/" + id(user);
    let groupPath: string | undefined;
    try {
      assert.equal(user.displayName, "QA Tester");
      await scim("Users", "POST", 409, profile);
      const group = await scim("Groups", "POST", 201, groupProfile(name, []));
      assert.ok(group.displayName === name, "unexpected group");
      groupPath = "Groups/" + id(group);
      const renamed = name + "-renamed";
      const path = groupPath;
      async function verifyMembership(present: boolean) {
        const saved = await scim(path);
        assert.equal(saved.id, group.id);
        assert.equal(saved.displayName, renamed);
        assert.deepEqual(
          saved.members.map((entry) => entry.value),
          present ? [user.id] : [],
        );
        assert.deepEqual(
          (await scim(userPath)).groups.map((entry) => entry.value),
          present ? [group.id] : [],
        );
        return saved;
      }

      // PingFederate sends type "value" by default. A rejected replacement must
      // leave both the previous name and the member's reverse link intact.
      const replacement = groupProfile(renamed, [{ value: user.id, type: "value" }]);
      await scim(path, "PUT", 200, replacement);
      await scim(path, "PUT", 400, groupProfile(name, [{ value: randomUUID() }]));
      await verifyMembership(true);

      if (externalId) {
        // Try the approved name and the source ID separately. Neither request
        // may rename the Group or remove its member.
        await scim(path, "PUT", 403, groupProfile(name + "-unlisted", []));
        await verifyMembership(true);
        await scim(path, "PUT", 403, { displayName: name, members: [] });
        const saved = await verifyMembership(true);
        assert.ok(!Object.hasOwn(saved, "externalId"), "Group read disclosed the pin");
      }

      // Replay empty and populated pushes, then repeat incremental membership
      // changes. Check both views after each delivery, including duplicates.
      for (const members of [[], [{ value: user.id }]]) {
        for (let delivery = 0; delivery < 2; delivery++) {
          await scim(path, "PUT", 200, groupProfile(renamed, members));
          await verifyMembership(members.length > 0);
        }
      }
      for (const op of ["remove", "add"]) {
        for (let delivery = 0; delivery < 2; delivery++) {
          await scim(path, "PATCH", 200, {
            schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            Operations: [...sourcePatch, { op, path: "members", value: [{ value: user.id }] }],
          });
          await verifyMembership(op === "add");
        }
      }
      for (const active of [false, true]) {
        await scim(userPath, "PATCH", 200, {
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "active", value: active }],
        });
        assert.equal((await scim(userPath)).active, active);
      }
      // Some directories delete populated Groups without first removing each member.
      await verifyMembership(true);
      await scim(path, "DELETE", 204);
      groupPath = undefined;
      await scim(path, "GET", 404);
      assert.deepEqual((await scim(userPath)).groups, []);

      if (pinned) {
        // Deletion reserves both the original name and the last display name.
        for (const label of [name, renamed]) {
          await scim("Groups", "POST", 409, groupProfile(label, []));
        }
      } else {
        const next = await scim("Groups", "POST", 201, groupProfile(renamed, []));
        groupPath = "Groups/" + id(next);
        assert.notEqual(next.id, group.id);
      }

      // Late deliveries must leave the User and any replacement untouched.
      await scim(path, "PUT", 404, replacement);
      await scim(path, "DELETE", 404);
      if (groupPath) {
        assert.deepEqual((await scim(groupPath)).members, []);
      }
      assert.deepEqual((await scim(userPath)).groups, []);
    } finally {
      await scim(userPath, "DELETE", 204);
      await scim(userPath, "GET", 404);
      if (groupPath) {
        assert.equal((await scim(groupPath)).members.length, 0);
        await scim(groupPath, "DELETE", 204);
      }
    }
    await empty();
  }
}
