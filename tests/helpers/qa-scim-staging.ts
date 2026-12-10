import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  ScimConfigurationStatus,
  ScimConfigurationMutationResult,
  ScimTokenResult,
} from "@openclaw-enterprise/contracts";
import { cookieHeaderFromSetCookie } from "../../packages/utils/src/index.ts";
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
    const scimHeaders = {
      authorization: "Bearer " + bearer,
      "content-type": "application/scim+json",
    };
    async function scim(path: string, method = "GET", expected = 200, body?: object) {
      const response = await request("/scim/v2/" + path, scimHeaders, method, expected, body);
      return (
        expected === 204
          ? {}
          : await response.json().catch(() => assert.fail(`invalid JSON from ${path}`))
      ) as Resource;
    }
    async function empty() {
      for (const kind of ["Users", "Groups"]) {
        assert.equal((await scim(kind + "?count=0")).totalResults, 0, `expected empty ${kind}`);
      }
    }
    await empty();
    const name = "scim-qa-" + randomUUID();
    const userName = name + "@example.test";
    const profile = { userName, externalId: randomUUID(), name: { formatted: "QA Tester" } };
    const user = await scim("Users", "POST", 201, profile);
    assert.ok(user.userName === userName, "unexpected user");
    const userPath = "Users/" + id(user);
    let groupPath: string | undefined;
    try {
      assert.equal(user.displayName, "QA Tester");
      await scim("Users", "POST", 409, profile);
      const group = await scim("Groups", "POST", 201, { displayName: name, members: [] });
      assert.ok(group.displayName === name, "unexpected group");
      groupPath = "Groups/" + id(group);
      const renamed = name + "-renamed";
      await scim(groupPath, "PUT", 200, {
        displayName: renamed,
        members: [{ value: user.id, type: "value" }],
      });
      await scim(groupPath, "PUT", 400, { displayName: name, members: [{ value: randomUUID() }] });
      const saved = await scim(groupPath);
      assert.equal(saved.displayName, renamed);
      assert.deepEqual(
        saved.members.map((m) => m.value),
        [user.id],
      );
      for (const active of [false, true]) {
        await scim(userPath, "PATCH", 200, {
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "active", value: active }],
        });
        assert.equal((await scim(userPath)).active, active);
      }
      // Some directories delete populated Groups without first removing each member.
      assert.deepEqual(
        (await scim(userPath)).groups.map((entry) => entry.value),
        [group.id],
      );
      await scim(groupPath, "DELETE", 204);
      groupPath = undefined;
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
