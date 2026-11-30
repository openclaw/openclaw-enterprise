import assert from "node:assert/strict";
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
