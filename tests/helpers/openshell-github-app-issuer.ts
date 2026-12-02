import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, get } from "node:https";
import type { TestContext } from "node:test";

import { validateGitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { listen } from "../fixtures/repository-credentials/process.ts";

async function material(name: string) {
  const path = process.env[`OCC_TEST_OPENSHELL_TOKEN_SERVICE_${name}`];
  assert.ok(path, `Missing controlled OpenShell issuer input ${name}`);
  return readFile(path);
}

/** The native owner uses this HTTPS issuer for enrollment, key verification and scheduled renewal. */
export async function startOpenShellGitHubIssuer(t: TestContext, namespaceId: string) {
  const permissions = { contents: "write", metadata: "read", pull_requests: "write" };
  const other = "fixture/other";
  let broader = false;
  let shortLived = false;
  const github = createGitHubProtocol({
    clock: { wallNow: Date.now },
    // The manually rotated grant becomes due during this test. The first and
    // scheduled grants remain valid for the usual hour.
    tokenLifetimeMs: () => (shortLived ? 425_000 : 3_600_000),
    tokenResponse: (packet) =>
      broader
        ? { ...packet, repositories: [...packet.repositories, { id: 74, full_name: other }] }
        : packet,
    additionalRepositories: [{ repository: other, repositoryId: "74" }],
    additionalPermissions: [permissions],
  });
  const ca = await material("CA_FILE");
  const apiOrigin = await listen(
    t,
    createServer(
      {
        cert: await material("ISSUER_CERT_FILE"),
        key: await material("ISSUER_KEY_FILE"),
      },
      github.handleRequest,
    ),
  );
  const policy = { namespaceId, profiles: ["github-repository"], nativeGit: "v1", permissions };
  const registry = validateGitHubRepositoryRegistry(
    {
      version: 1,
      backendId: "controlled-github",
      providerInstanceId: "controlled-installation",
      appId: fixtureAppId,
      githubInstallationId: fixtureInstallationId,
      maximumDurationSeconds: 600,
      repositories: [
        {
          repositoryRef: "selected",
          repositoryId: fixtureRepositoryId,
          repository: fixtureRepository,
          namespaces: [policy],
        },
        { repositoryRef: "name-only", repository: other, namespaces: [policy] },
      ],
    },
    undefined,
    { allowNameOnlyNativeRepositories: true },
  );
  const repositoryNetworkPolicyCeiling = [
    { repository: fixtureRepository, access: "write" },
    { repository: other, access: "write" },
  ] as const;

  async function verifyToken(value: string) {
    for (const [repo, expected] of [
      [fixtureRepository, 200],
      [other, 404],
    ] as const) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        get(
          `${apiOrigin}/repos/${repo}`,
          {
            ca,
            signal: t.signal,
            headers: { authorization: `Bearer ${value}` },
          },
          (response) => {
            response.once("error", reject);
            response.once("end", () => resolve(response.statusCode));
            response.resume();
          },
        ).once("error", reject);
      });
      assert.equal(status, expected);
    }
    const index = github.trace.findLast(
      ({ target }) => target === `/repos/${fixtureRepository}`,
    )?.tokenIndex;
    assert.ok(index);
    const mint = github.issuesOfTokens.find((issue) => issue.index === index);
    assert.deepEqual(mint?.repositoryIds, [Number(fixtureRepositoryId)]);
    assert.deepEqual(mint?.permissions, permissions);
    return index;
  }

  return {
    registry,
    repositoryNetworkPolicyCeiling,
    issuerOptions: { apiOrigin, ca },
    github,
    verifyToken,
    returnBroaderScope(value: boolean) {
      broader = value;
    },
    returnShortLivedToken(value: boolean) {
      shortLived = value;
    },
  };
}
