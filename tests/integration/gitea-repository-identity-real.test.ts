import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GiteaRepositoryDriver } from "../../apps/controller/src/drivers/repo/gitea/index.ts";

test(
  "Gitea verifies the current private repository and refuses its predecessor at the same path",
  {
    skip:
      process.env.OCC_TEST_GITEA_IDENTITY_REAL !== "1" &&
      "requires two generations of a disposable private Gitea repository",
  },
  async () => {
    const origin = process.env.OCC_TEST_GITEA_ORIGIN;
    const repository = process.env.OCC_TEST_GITEA_REPOSITORY;
    const current = process.env.OCC_TEST_GITEA_REPOSITORY_ID;
    const previous = process.env.OCC_TEST_GITEA_PREVIOUS_ID;
    const credentialFile = process.env.OCC_TEST_GITEA_TOKEN_FILE;
    assert.ok(origin && repository && current && previous && credentialFile);
    assert.notEqual(current, previous);
    const credential = (await readFile(credentialFile, "utf8")).trim();

    async function verify(repositoryId: string, token: string) {
      const namespaceId = "test";
      const driver = new GiteaRepositoryDriver(
        { driverId: "gitea", backendId: "forge" },
        {
          version: 1,
          providerInstanceId: "disposable",
          backendId: "forge",
          origin,
          repositories: [
            {
              repositoryRef: "project",
              repositoryId,
              repository,
              namespaces: [{ namespaceId, sourceId: "fixture-source", maximumAccess: "read" }],
            },
          ],
        },
        { sessionDurationSeconds: 60 },
      );
      const [binding] = driver.resolve({
        namespaceId,
        bindings: [{ repositoryRef: "project", profile: "git-read" }],
      }).bindings;
      assert.ok(binding);
      return driver.verifyRepositoryIdentity({
        namespaceId,
        binding,
        credential: token,
        signal: AbortSignal.timeout(15_000),
      });
    }

    assert.equal(await verify(current, credential), true);
    assert.equal(await verify(previous, credential), false);
    assert.equal(await verify(current, "invalid-fixture-token"), false);
  },
);
