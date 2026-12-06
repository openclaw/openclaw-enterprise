import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { keycloakIssuer, keycloakRealmFile, prepareKeycloak } from "../../scripts/ci/keycloak.ts";
import {
  keycloakAdminRequestUrl,
  keycloakClientTokenUrl,
  keycloakIssuerOrigin,
} from "../helpers/ci-keycloak-urls.ts";
import { commandCalls, writeCommand } from "../helpers/fake-commands.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const repositoryRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const cleanupPath = join(repositoryRoot, "scripts/ci/cleanup.ts");

type Realm = {
  clients: { secret: string; redirectUris: string[]; attributes: Record<string, unknown> }[];
  users: { username: string; credentials: { value: string }[] }[];
};

function assertRealm(realm: unknown): asserts realm is Realm {
  assert.ok(typeof realm === "object" && realm !== null);
  assert.ok("clients" in realm && Array.isArray(realm.clients));
  const clients: unknown[] = realm.clients;
  for (const client of clients) {
    assert.ok(typeof client === "object" && client !== null);
    assert.ok("secret" in client && typeof client.secret === "string");
    assert.ok(
      "redirectUris" in client &&
        Array.isArray(client.redirectUris) &&
        client.redirectUris.every((uri: unknown) => typeof uri === "string"),
    );
    assert.ok(
      "attributes" in client &&
        typeof client.attributes === "object" &&
        client.attributes !== null &&
        !Array.isArray(client.attributes),
    );
  }
  assert.ok("users" in realm && Array.isArray(realm.users));
  const users: unknown[] = realm.users;
  for (const user of users) {
    assert.ok(
      typeof user === "object" &&
        user !== null &&
        "username" in user &&
        typeof user.username === "string",
    );
    assert.ok(
      "credentials" in user &&
        Array.isArray(user.credentials) &&
        user.credentials.every(
          (credential: unknown) =>
            typeof credential === "object" &&
            credential !== null &&
            "value" in credential &&
            typeof credential.value === "string",
        ),
    );
  }
}

function parseRealm(text: string): Realm {
  const realm: unknown = JSON.parse(text);
  assertRealm(realm);
  return realm;
}

type KeycloakResource = { name: string; directory: string };
function fixture(t: TestContext) {
  return temporaryDirectory(t, "ci-keycloak-test-");
}

test("Keycloak credential URLs reject destinations outside the prepared lane", () => {
  assert.equal(keycloakIssuerOrigin(keycloakIssuer), "https://keycloak.oce.localhost");
  assert.equal(
    keycloakIssuerOrigin("https://keycloak.oce.test/realms/oce-partner/"),
    "https://keycloak.oce.test",
  );
  for (const issuer of [
    "http://keycloak.oce.localhost/realms/oce",
    "https://keycloak.oce.localhost:8443/realms/oce",
    "https://127.0.0.1/realms/oce",
    "https://keycloak.oce.localhost.example.test/realms/oce",
    "https://user@keycloak.oce.localhost/realms/oce",
    "https://keycloak.oce.localhost/realms/oce?redirect=1",
    "https://keycloak.oce.localhost/realms/oce#fragment",
    "https://keycloak.oce.localhost/realms/oce%2fother",
    "https://keycloak.oce.localhost/not-a-realm",
  ]) {
    assert.throws(() => keycloakIssuerOrigin(issuer), /Keycloak fixture/);
  }
});

test("Keycloak admin URLs confine paths to the selected realm", () => {
  const clientId = "console&search=other#fragment";
  const clients = new URL(
    keycloakAdminRequestUrl(
      keycloakIssuer,
      `/clients?clientId=${encodeURIComponent(clientId)}`,
      "oce-partner",
    ),
  );
  assert.equal(clients.origin, "https://keycloak.oce.localhost");
  assert.equal(clients.pathname, "/admin/realms/oce-partner/clients");
  assert.deepEqual([...clients.searchParams], [["clientId", clientId]]);
  assert.equal(
    keycloakAdminRequestUrl(keycloakIssuer, "/users/user_1/groups/group-1"),
    "https://keycloak.oce.localhost/admin/realms/oce/users/user_1/groups/group-1",
  );
  for (const path of [
    "/../../master",
    "/clients/../users",
    "/clients/%2e%2e/users",
    "/clients/a%2fb",
    "//other.example.test/admin",
    "/clients\\..\\users",
    "/clients#fragment",
    "/clients?search=raw\nline",
  ]) {
    assert.throws(() => keycloakAdminRequestUrl(keycloakIssuer, path), /realm admin path/);
  }
  assert.throws(
    () => keycloakAdminRequestUrl(keycloakIssuer, "/clients", "../master"),
    /Keycloak fixture realm/,
  );
});

test("Keycloak secret rotation accepts only the selected realm token endpoint", () => {
  const path = "/realms/oce-partner/protocol/openid-connect/token";
  const tokenUrl = `https://keycloak.oce.test${path}`;
  assert.equal(keycloakClientTokenUrl(keycloakIssuer, tokenUrl, "oce-partner"), tokenUrl);
  for (const candidate of [
    `http://keycloak.oce.test${path}`,
    `https://other.example.test${path}`,
    `https://keycloak.oce.test:8443${path}`,
    "https://keycloak.oce.test/realms/oce/protocol/openid-connect/token",
    `${tokenUrl}?redirect=1`,
    `${tokenUrl}#fragment`,
  ]) {
    assert.throws(
      () => keycloakClientTokenUrl(keycloakIssuer, candidate, "oce-partner"),
      /Keycloak fixture/,
    );
  }
});

test("Keycloak realm requests validate before sending credentials", async (t) => {
  const { keycloakRealmAdmin } = await import("../helpers/ci-keycloak-realm.ts");
  const requests: { url: string; redirect: RequestRedirect | undefined }[] = [];
  // The real helper must reject before fetch; the interceptor cannot contact a provider.
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({ url, redirect: init?.redirect });
    return Response.json(
      new URL(url).pathname === "/realms/master/protocol/openid-connect/token"
        ? { access_token: "synthetic-admin-token" }
        : [],
    );
  });
  const admin = { username: "fixture-admin", password: "synthetic-admin-password" };
  await assert.rejects(
    keycloakRealmAdmin("https://other.example.test/realms/oce", admin, "GET", "/clients"),
    /Keycloak fixture/,
  );
  await assert.rejects(
    keycloakRealmAdmin(keycloakIssuer, admin, "GET", "/clients/%2e%2e/%2e%2e/master"),
    /realm admin path/,
  );
  assert.deepEqual(requests, []);
  assert.deepEqual(await keycloakRealmAdmin(keycloakIssuer, admin, "GET", "/clients"), []);
  assert.deepEqual(requests, [
    {
      url: "https://keycloak.oce.localhost/realms/master/protocol/openid-connect/token",
      redirect: "error",
    },
    { url: "https://keycloak.oce.localhost/admin/realms/oce/clients", redirect: "error" },
  ]);
});

test("Keycloak realm lifecycle and rotation reject redirects at every credential request", async (t) => {
  const { createKeycloakTestRealm, rotateKeycloakClientSecret } =
    await import("../helpers/ci-keycloak-realm.ts");
  const requests: {
    url: string;
    method: string | undefined;
    redirect: RequestRedirect | undefined;
  }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({ url, method: init?.method, redirect: init?.redirect });
    const target = new URL(url);
    if (target.pathname === "/realms/master/protocol/openid-connect/token") {
      return Response.json({ access_token: "synthetic-admin-token" });
    }
    if (target.pathname === "/admin/realms" && init?.method === "POST") {
      return new Response(null, { status: 201 });
    }
    if (target.pathname === "/admin/realms/oce-partner" && init?.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (target.pathname === "/admin/realms/oce-partner/clients") {
      assert.deepEqual([...target.searchParams], [["clientId", "console&search=other"]]);
      return Response.json([{ id: "client-1" }]);
    }
    if (target.pathname === "/admin/realms/oce-partner/clients/client-1/client-secret") {
      return Response.json({ value: "synthetic-next-secret" });
    }
    assert.equal(
      target.href,
      "https://keycloak.oce.test/realms/oce-partner/protocol/openid-connect/token",
    );
    return Response.json({ error: "invalid_client" }, { status: 401 });
  });
  const admin = { username: "fixture-admin", password: "synthetic-admin-password" };
  await assert.rejects(
    rotateKeycloakClientSecret(
      keycloakIssuer,
      admin,
      "console",
      "synthetic-old-secret",
      "https://other.example.test/realms/oce/protocol/openid-connect/token",
    ),
    /Keycloak fixture/,
  );
  assert.equal(requests.length, 0);
  await t.test("the registered cleanup stays on the prepared server", async (child) => {
    const realm = await createKeycloakTestRealm(child, keycloakIssuer, admin, "oce-partner");
    assert.equal(realm.issuer, "https://keycloak.oce.localhost/realms/oce-partner");
  });
  assert.equal(
    await rotateKeycloakClientSecret(
      keycloakIssuer,
      admin,
      "console&search=other",
      "synthetic-old-secret",
      "https://keycloak.oce.test/realms/oce-partner/protocol/openid-connect/token",
      "oce-partner",
    ),
    "synthetic-next-secret",
  );
  assert.equal(requests.length, 9);
  assert.ok(requests.every((request) => request.redirect === "error"));
  assert.ok(requests.some((request) => request.method === "DELETE"));
});

test("the Keycloak realm fixture holds no secret", async () => {
  const realm = parseRealm(await readFile(keycloakRealmFile, "utf8"));
  const [client] = realm.clients;
  assert.ok(client);
  // Every credential is a placeholder that preparation fills from per-run values.
  assert.match(client.secret, /^\$\{[A-Z_]+\}$/);
  assert.deepEqual(
    client.redirectUris.map((uri) => /^\$\{[A-Z_]+\}$/.test(uri)),
    [true],
  );
  for (const user of realm.users) {
    assert.deepEqual(
      user.credentials.map((credential) => /^\$\{[A-Z_]+\}$/.test(credential.value)),
      [true],
      user.username,
    );
  }
});

test("Keycloak preparation refuses an unset realm placeholder before starting a container", async (t) => {
  const root = await fixture(t);
  const realm = parseRealm(await readFile(keycloakRealmFile, "utf8"));
  const [client] = realm.clients;
  assert.ok(client);
  client.attributes["post.logout.redirect.uris"] = "${OCE_KEYCLOAK_UNSET_FOR_TEST}";
  const realmFile = join(root, "realm.json");
  await writeFile(realmFile, JSON.stringify(realm));
  const commands: string[][] = [];
  const resources: KeycloakResource[] = [];
  // Keycloak would import the unset placeholder as literal text, so the lane must stop.
  await assert.rejects(
    prepareKeycloak({
      stateDirectory: root,
      name: "openclaw-ci-kc-test-0123456789ab",
      realmFile,
      execFile: async (command: string, args: string[]) => {
        commands.push([command, ...args]);
        return { stdout: "", stderr: "" };
      },
      ensureImage: async () => {},
      portAccepts: async () => false,
      reservePort: async () => 40443,
      registerResource: async (details) => {
        resources.push(details);
        return details;
      },
      saveState: async () => {},
    }),
    /^Error: Keycloak placeholders step failed: .*OCE_KEYCLOAK_UNSET_FOR_TEST/,
  );
  assert.deepEqual(commands, []);
  // The resource is recorded first, so cleanup still runs after the refusal.
  assert.equal(resources.length, 1);
});

test("cleanup removes the owned Keycloak container and its private directory", async (t) => {
  const root = await fixture(t);
  const bin = join(root, "bin");
  await mkdir(bin);
  const log = join(root, "docker.log");
  await writeCommand(bin, "docker", "exit 0\n", { log });
  const prefix = "openclaw-ci-local-keycloak1234";
  const name = `openclaw-ci-kc-${prefix}-0123456789ab`;
  const directory = join(root, name);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "secrets.json"), "{}", { mode: 0o600 });
  const statePath = join(root, "state.json");
  await writeFile(
    statePath,
    JSON.stringify({
      version: 1,
      repositoryRoot,
      lane: "keycloak-oidc",
      prefix,
      resources: [
        { id: "keycloak-server-1", kind: "keycloak-server", owner: prefix, name, directory },
      ],
    }),
    { mode: 0o600 },
  );

  const result = spawnSync(process.execPath, [cleanupPath, "--state", statePath], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, OCC_DOCKER_BIN: join(bin, "docker") },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await commandCalls(log), [
    `rm --force --volumes ${name}`,
    `ps --all --filter name=^${name}$ --format {{.Names}}`,
  ]);
  await assert.rejects(stat(directory), { code: "ENOENT" });
  await assert.rejects(stat(statePath), { code: "ENOENT" });
});

test("Keycloak preparation uses loopback DNS with Docker and a loopback high port with Podman", async (t) => {
  for (const [docker, addresses, accepted] of [
    ["docker", ["127.0.0.1", "::1"], true],
    ["docker", ["127.0.0.1", "192.0.2.1"], false],
    ["docker", ["::1"], false],
    ["podman", [], true],
  ] satisfies [string, string[], boolean][]) {
    const podman = docker === "podman";
    const hostPort = podman ? 18443 : 443;
    await t.test(`${docker}: ${addresses.join(",") || "no DNS lookup"}`, async (t) => {
      const root = await fixture(t);
      const commands: string[] = [];
      // Exercise real certificate preparation and host gating, stopping at the
      // container boundary; the live lane separately proves HTTPS readiness.
      await assert.rejects(
        prepareKeycloak({
          stateDirectory: root,
          name: "openclaw-ci-kc-dns-test-0123456789ab",
          docker,
          ensureImage: async () => {},
          portAccepts: async (port) => {
            assert.equal(port, hostPort);
            return false;
          },
          reservePort: async () => 40443,
          registerResource: async (details) => details,
          saveState: async () => {},
          lookupAll: async () => {
            assert.equal(podman, false, "Podman connects to the loopback socket directly");
            return addresses.map((address) => ({ address }));
          },
          log: () => {},
          execFile: async (command: string, args: string[]) => {
            commands.push(command);
            if (command === "openssl") {
              return promisify(execFile)(command, args);
            }
            if (command === "sudo") {
              return { stdout: "", stderr: "" };
            }
            assert.equal(command, docker);
            assert.equal(args[args.indexOf("--publish") + 1], `127.0.0.1:${hostPort}:8443`);
            assert.ok(args.includes("--hostname=https://keycloak.oce.localhost"));
            throw new Error("test container boundary");
          },
        }),
        accepted
          ? /Keycloak start step failed: test container boundary/
          : /Keycloak hosts step failed:.*not restricted to loopback/,
      );
      assert.equal(commands.includes("sudo"), !accepted);
      assert.equal(commands.includes(docker), accepted);
    });
  }
});
