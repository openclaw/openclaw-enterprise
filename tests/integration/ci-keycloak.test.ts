import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { keycloakIssuer, keycloakRealmFile, prepareKeycloak } from "../../scripts/ci/keycloak.ts";
import {
  createKeycloakTestRealm,
  keycloakRealmAdmin,
  rotateKeycloakClientSecret,
} from "../helpers/ci-keycloak-realm.ts";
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

const admin = { username: "fixture-admin", password: "synthetic-admin-password" };
const origin = "https://keycloak.oce.localhost";
const realms = `${origin}/admin/realms`;
const tokenPath = "/protocol/openid-connect/token";
const clientUuid = "ca1d2afa-bd64-47d7-a97d-8fc536e78f6d";

type Exchange = [
  target: string,
  reply: Response | ((request: Request) => Response | Promise<Response>),
];

function adminLogin(token = "synthetic-admin-token"): Exchange {
  return [`POST ${origin}/realms/master${tokenPath}`, Response.json({ access_token: token })];
}

function expectKeycloakRequests(t: TestContext, ...expected: Exchange[]) {
  let sent = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const exchange = expected[sent++];
    const request = new Request(input, init);
    const target = `${request.method} ${request.url}`;
    assert.ok(exchange, `unexpected request to ${target}`);
    const [destination, reply] = exchange;
    assert.equal(target, destination);
    assert.equal(request.redirect, "error");
    return typeof reply === "function" ? reply(request) : reply;
  });
  t.after(() => assert.equal(sent, expected.length, "expected all Keycloak requests"));
}

// URL normalization would turn either path into an issuer for master.
for (const parent of ["..", "%2e%2e"]) {
  test(`Keycloak refuses an issuer containing ${parent} before it can select master`, async (t) => {
    expectKeycloakRequests(t);
    await assert.rejects(
      keycloakRealmAdmin(`${keycloakIssuer}/${parent}/master`, admin, "GET", "/clients"),
      /Keycloak fixture/,
    );
  });
}

test("Keycloak rejects invalid issuers before requesting an admin token", async (t) => {
  expectKeycloakRequests(t);
  for (const issuer of [
    "http://keycloak.oce.localhost/realms/oce",
    "https://keycloak.oce.localhost:8443/realms/oce",
    "https://keycloak.oce.test/realms/oce",
    "https://127.0.0.1/realms/oce",
    "https://keycloak.oce.localhost.example.test/realms/oce",
    "https://user@keycloak.oce.localhost/realms/oce",
    `${keycloakIssuer}?redirect=1`,
    `${keycloakIssuer}#fragment`,
    `${keycloakIssuer}%2fother`,
    `${origin}/not-a-realm`,
  ]) {
    await assert.rejects(keycloakRealmAdmin(issuer, admin, "GET", "/clients"), /Keycloak fixture/);
  }
});

test("a malformed admin token cannot reach the request or its header diagnostics", async (t) => {
  expectKeycloakRequests(t, adminLogin("synthetic\ninvalid"));
  await assert.rejects(keycloakRealmAdmin(keycloakIssuer, admin, "GET", "/clients"), {
    message: "invalid Keycloak admin token",
  });
});

test("Keycloak confines admin paths to the issuer realm before sending credentials", async (t) => {
  expectKeycloakRequests(t);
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
    await assert.rejects(
      keycloakRealmAdmin(keycloakIssuer, admin, "GET", path),
      /realm admin path/,
    );
  }
});

test("Keycloak checks the token endpoint before looking up the client", async (t) => {
  expectKeycloakRequests(t);
  const path = `/realms/oce${tokenPath}`;
  for (const candidate of [
    `http://keycloak.oce.test${path}`,
    `https://other.example.test${path}`,
    `https://keycloak.oce.test:8443${path}`,
    `${origin}/realms/partner${tokenPath}`,
    `${origin}/realms/partner/%2e%2e/oce${tokenPath}`,
    `${origin}${path}?redirect=1`,
    `${origin}${path}#fragment`,
  ]) {
    await assert.rejects(
      rotateKeycloakClientSecret(keycloakIssuer, admin, "console", "old", candidate),
      /Keycloak fixture/,
    );
  }
});

test("Keycloak never lists all clients for a blank rotation target", async (t) => {
  expectKeycloakRequests(t);
  await assert.rejects(
    rotateKeycloakClientSecret(keycloakIssuer, admin, " ", "old", `${keycloakIssuer}${tokenPath}`),
    /nonblank Keycloak client ID/,
  );
});

test("Keycloak refuses to rotate a different client returned by the lookup", async (t) => {
  expectKeycloakRequests(t, adminLogin(), [
    `GET ${realms}/oce/clients?clientId=console`,
    Response.json([{ id: clientUuid, clientId: "other" }]),
  ]);
  await assert.rejects(
    rotateKeycloakClientSecret(
      keycloakIssuer,
      admin,
      "console",
      "old",
      `${keycloakIssuer}${tokenPath}`,
    ),
    /matching Keycloak client/,
  );
});

test("Keycloak refuses reserved or unsafe disposable realm names before sign-in", async (t) => {
  expectKeycloakRequests(t);
  for (const name of ["master", "oce", "../master"]) {
    await assert.rejects(
      createKeycloakTestRealm(t, keycloakIssuer, admin, name),
      /disposable Keycloak realm/,
    );
  }
});

for (const status of [409, 200]) {
  test(`The fixture skips realm deletion when Keycloak creation returns HTTP ${status}`, async (t) => {
    expectKeycloakRequests(t, adminLogin(), [`POST ${realms}`, new Response(null, { status })]);
    await t.test("run cleanup after the refused creation", async (child) => {
      await assert.rejects(
        createKeycloakTestRealm(child, keycloakIssuer, admin, "oce-partner"),
        (error: unknown) =>
          error instanceof Error && error.message.includes(`answered HTTP ${status}`),
      );
    });
  });
}

test("Keycloak creates and removes a realm only on the prepared server", async (t) => {
  expectKeycloakRequests(
    t,
    adminLogin(),
    [`POST ${realms}`, new Response(null, { status: 201 })],
    adminLogin("cleanup-token"),
    [
      `DELETE ${realms}/oce-partner`,
      (request) => {
        assert.equal(request.headers.get("authorization"), "Bearer cleanup-token");
        return new Response(null, { status: 204 });
      },
    ],
  );
  await t.test("run the registered cleanup", async (child) => {
    await createKeycloakTestRealm(
      child,
      "https://keycloak.oce.localhost:443/realms/oce/",
      admin,
      "oce-partner",
    );
  });
});

test("Keycloak confines rotation and encodes the exact previous credentials", async (t) => {
  const partner = `${realms}/oce-partner`;
  const tokenUrl = `https://keycloak.oce.test/realms/oce-partner${tokenPath}`;
  const clientId = "console+web&search=other#fragment";
  expectKeycloakRequests(
    t,
    adminLogin(),
    [
      `GET ${partner}/clients?clientId=console%2Bweb%26search%3Dother%23fragment`,
      Response.json([{ id: clientUuid, clientId }]),
    ],
    adminLogin(),
    [
      `POST ${partner}/clients/${clientUuid}/client-secret`,
      Response.json({ type: "secret", value: "next-secret" }),
    ],
    [
      `POST ${tokenUrl}`,
      async (request) => {
        // Keycloak must reject the actual previous credentials after form decoding.
        const encoded = "console%2Bweb%26search%3Dother%23fragment:old+%2B%3Asecret";
        assert.equal(
          request.headers.get("authorization"),
          `Basic ${Buffer.from(encoded).toString("base64")}`,
        );
        const grant = new URLSearchParams(await request.text());
        assert.deepEqual(grant.getAll("grant_type"), ["refresh_token"]);
        assert.deepEqual(grant.getAll("refresh_token"), ["unused-test-grant"]);
        return Response.json({ error: "unauthorized_client" }, { status: 401 });
      },
    ],
  );
  await rotateKeycloakClientSecret(
    `${origin}/realms/oce-partner`,
    admin,
    clientId,
    "old +:secret",
    tokenUrl,
  );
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
