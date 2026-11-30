import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import https, { type RequestOptions } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";

import { GiteaRepositoryDriver } from "../../apps/controller/src/drivers/repo/gitea/index.ts";

const registry = {
  version: 1,
  backendId: "gitea-primary",
  providerInstanceId: "forge",
  origin: "https://forge.example.test:8443",
  repositories: [
    {
      repositoryRef: "app",
      repositoryId: "41",
      repository: "team/app",
      namespaces: [{ namespaceId: "team", sourceId: "forge-app-source", maximumAccess: "write" }],
    },
    {
      repositoryRef: "internal",
      repositoryId: "42",
      repository: "platform/internal",
      namespaces: [
        { namespaceId: "platform", sourceId: "forge-private-source", maximumAccess: "read" },
      ],
    },
  ],
};

const owner = { driverId: "gitea-policy", backendId: "gitea-primary" };
const configuration = { sessionDurationSeconds: 600 };

test("repository discovery and binding enforce Namespace policy and keep registered Source IDs private", async () => {
  const driver = new GiteaRepositoryDriver(owner, registry, configuration);
  assert.deepEqual(await driver.listOptions({ namespaceId: "team" }), {
    options: [
      { repositoryRef: "app", displayName: "team/app", allowedProfiles: ["git-read", "git-write"] },
    ],
  });
  assert.throws(
    () =>
      driver.resolve({
        namespaceId: "team",
        bindings: [{ repositoryRef: "internal", profile: "git-read" }],
      }),
    /not permitted/,
  );
  assert.throws(
    () =>
      driver.resolve({
        namespaceId: "platform",
        bindings: [{ repositoryRef: "internal", profile: "git-write" }],
      }),
    /not permitted/,
  );
  const [binding] = driver.resolve({
    namespaceId: "team",
    bindings: [{ repositoryRef: "app", profile: "git-write" }],
  }).bindings;
  assert.ok(binding);
  assert.equal(binding.grant.repositoryId, "41");
  assert.equal(
    driver.resolveGitBinding({ namespaceId: "team", binding })?.sourceId,
    "forge-app-source",
  );
  assert.equal(
    driver.resolveGitBinding({
      namespaceId: "team",
      binding: { ...binding, grant: { ...binding.grant, repositoryId: "42" } },
    }),
    undefined,
  );
});

test("Repository requests are confined to one HTTPS host, repository and granted smart Git actions", () => {
  const driver = new GiteaRepositoryDriver(owner, registry, configuration);
  const resolve = (profile: string) => {
    const [binding] = driver.resolve({
      namespaceId: "team",
      bindings: [{ repositoryRef: "app", profile }],
    }).bindings;
    assert.ok(binding);
    const plan = driver.resolveGitBinding({ namespaceId: "team", binding });
    assert.ok(plan);
    return plan;
  };
  assert.equal(resolve("git-read").origin, "https://forge.example.test:8443");
  assert.deepEqual(resolve("git-read").rules, [
    { method: "GET", path: "/team/app.git/info/refs", service: "git-upload-pack" },
    { method: "POST", path: "/team/app.git/git-upload-pack" },
  ]);
  assert.deepEqual(resolve("git-write").rules.slice(2), [
    { method: "GET", path: "/team/app.git/info/refs", service: "git-receive-pack" },
    { method: "POST", path: "/team/app.git/git-receive-pack" },
  ]);
});

test("startup rejects a registry that can redirect a credential or identify the same path twice", () => {
  for (const origin of [
    "http://forge.example.test",
    "https://user@forge.example.test",
    "https://forge.example.test/route",
    "https://forge.example.test?foo",
  ]) {
    assert.throws(() => new GiteaRepositoryDriver(owner, { ...registry, origin }, configuration), {
      message: "The Gitea repository registry is invalid.",
    });
  }
  assert.throws(
    () =>
      new GiteaRepositoryDriver(
        owner,
        {
          ...registry,
          repositories: [
            registry.repositories[0],
            { ...registry.repositories[1], repository: "team/app" },
          ],
        },
        configuration,
      ),
    { message: "The Gitea repository registry is invalid." },
  );
});

test("provider verification refuses a recreated or public repository at the same authorized path", async (context) => {
  const driver = new GiteaRepositoryDriver(owner, registry, configuration);
  const [binding] = driver.resolve({
    namespaceId: "team",
    bindings: [{ repositoryRef: "app", profile: "git-read" }],
  }).bindings;
  assert.ok(binding);
  let identity = { id: 41, private: true, full_name: "Team/App" };
  const request = context.mock.method(
    https,
    "request",
    (url: string, options: RequestOptions, respond: (response: IncomingMessage) => void) => {
      assert.equal(url, "https://forge.example.test:8443/api/v1/repos/team/app");
      assert.equal(options.rejectUnauthorized, true);
      return Object.assign(new EventEmitter(), {
        end() {
          const response = Object.assign(new PassThrough(), { statusCode: 200 });
          respond(response as unknown as IncomingMessage);
          response.end(JSON.stringify(identity));
        },
      });
    },
  );
  syncBuiltinESMExports();
  const scope = {
    namespaceId: "team",
    binding,
    credential: "fixture-only",
    signal: new AbortController().signal,
  };
  try {
    assert.equal(await driver.verifyRepositoryIdentity(scope), true);
    identity = { ...identity, id: 55 };
    assert.equal(await driver.verifyRepositoryIdentity(scope), false);
    identity = { ...identity, id: 41, private: false };
    assert.equal(await driver.verifyRepositoryIdentity(scope), false);
    assert.equal(
      await driver.verifyRepositoryIdentity({ ...scope, namespaceId: "platform" }),
      false,
    );
    assert.equal(request.mock.callCount(), 3);
  } finally {
    request.mock.restore();
    syncBuiltinESMExports();
  }
});
