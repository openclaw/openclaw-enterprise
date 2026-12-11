import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type { GitHubAppInstallation } from "../../packages/contracts/src/index.ts";
import { fixtureAppId } from "../fixtures/repository-credentials/github/protocol.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { startOpenShellGitHubIssuer } from "./openshell-github-app-issuer.ts";
import { databaseUrl } from "./postgres-database.mjs";
import { createPostgresOpenShellTokenService } from "./postgres-openshell-token-service.ts";
import { waitFor } from "./wait-for.ts";

export async function checkEndpointRecovery(t: TestContext) {
  assert.ok(databaseUrl);
  const proxy = await commitAckProxy(databaseUrl);
  t.after(() => proxy.close());
  const { namespaceId, inject, backend, client, workspace, github, retainedSecrets, pool } =
    await createPostgresOpenShellTokenService(t, {
      operatorTls: true,
      liveGitHub: true,
      startGitHubIssuer: startOpenShellGitHubIssuer,
      transportDatabaseUrl: proxy.url,
    });
  assert.ok(github && client instanceof GrpcOpenShellGatewayClient);
  const operator = backend.client.credentialClientForNamespace(workspace);
  assert.ok(operator instanceof GrpcOpenShellGatewayClient);
  const issuer = github.github;
  const input = {
    namespaceId,
    appId: fixtureAppId,
    privateKey: issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const root = "/credential-clients";
  const preview = await inject("POST", root + "/github-app/preview", input);
  assert.equal(preview.statusCode, 200, preview.body);
  const creation = t.mock.method(client, "createSecret");
  const saved = await inject("POST", root, {
    ...input,
    kind: "github-app",
    displayName: "Recovery",
    registrationId: randomUUID(),
    installations: preview.json().data.installations,
  });
  creation.mock.restore();
  assert.equal(saved.statusCode, 201, saved.body);
  const secret = await creation.mock.calls[0]?.result;
  assert.ok(secret);
  retainedSecrets.push(secret);
  const id: string = saved.json().data.id;
  const path = root + "/" + id + "/github-app/installations";
  const review = async () => {
    const response = await inject("GET", path);
    assert.equal(response.statusCode, 200, response.body);
    const { version, installations, approved } = response.json().data;
    return {
      version: version as string,
      installations: installations as GitHubAppInstallation[],
      approved: approved as GitHubAppInstallation[],
    };
  };
  const change = (version: string, installations: GitHubAppInstallation[]) =>
    inject("PUT", path, { version, installations });
  const original = issuer.installations[0]!;
  issuer.installations.push({
    ...original,
    id: 42,
    target_id: 2,
    account: { ...original.account, id: 2, login: "second" },
  });
  const { version, installations } = await review();
  const replace = operator.setSecretRefreshUse.bind(operator);

  // Management credentials cannot change destinations. Even the operator
  // cannot use a matching name and version to edit a replacement Secret.
  await assert.rejects(
    client.setSecretRefreshUse(
      workspace,
      secret.name,
      secret.id,
      secret.resourceVersion,
      [],
      t.signal,
    ),
    { reason: "unauthorized" },
  );
  await assert.rejects(
    replace(workspace, secret.name, randomUUID(), secret.resourceVersion, [], t.signal),
    { reason: "stale" },
  );
  // Rotate the actual Secret after the Driver reads it. The stale write must
  // not publish a new approval or overwrite the winning resource version.
  const stale = t.mock.method(
    operator,
    "setSecretRefreshUse",
    async (...args: Parameters<typeof replace>) => {
      await client.updateSecret(workspace, secret.name, input.privateKey, args[3], t.signal);
      return replace(...args);
    },
  );
  const refused = await change(version, installations);
  stale.mock.restore();
  assert.equal(refused.statusCode, 409, refused.body);
  const prior = await review();
  assert.equal(prior.approved.length, 1);
  const rotated = await client.getSecret(workspace, secret.name, t.signal);
  assert.deepEqual(rotated?.allowedEndpoints, secret.allowedEndpoints);

  // A timeout can precede delivery. Cancel the addition before that write
  // arrives. Its late result must be recoverable but cannot authorize use.
  const delayed = t.mock.method(
    operator,
    "setSecretRefreshUse",
    async (..._args: Parameters<typeof replace>) => {
      throw new Error("request timed out");
    },
  );
  const timeout = await change(prior.version, installations);
  delayed.mock.restore();
  assert.equal(timeout.statusCode, 503, timeout.body);
  const cancel = await change(prior.version, prior.approved);
  assert.equal(cancel.statusCode, 200, cancel.body);
  const [ws, name, expected, rv, urls] = delayed.mock.calls[0]!.arguments;
  await replace(ws, name, expected, rv, urls, t.signal);
  const late = await review();
  assert.equal(late.approved.length, 1);
  assert.equal((await inject("GET", path + "/42/repositories")).statusCode, 409);
  const restored = await change(late.version, late.approved);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual(
    (await client.getSecret(workspace, secret.name, t.signal))?.allowedEndpoints,
    secret.allowedEndpoints,
  );

  // Deliver the write to OpenShell but drop its reply. Read-back must verify
  // the original identity and exact new list without a second mutation.
  const lost = t.mock.method(
    operator,
    "setSecretRefreshUse",
    async (...args: Parameters<typeof replace>) => {
      await replace(...args);
      throw new Error("lost response");
    },
  );
  const accepted = await change((await review()).version, installations);
  lost.mock.restore();
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(lost.mock.callCount(), 1);
  assert.equal((await review()).approved.length, 2);

  // In the opposite direction a late removal must lose its version check.
  // Reapproval cannot report success while that write can still undo it.
  const beforeRemoval = await review();
  const removing = t.mock.method(
    operator,
    "setSecretRefreshUse",
    async (..._args: Parameters<typeof replace>) => {
      throw new Error("removal timed out");
    },
  );
  const interrupted = await change(beforeRemoval.version, prior.approved);
  removing.mock.restore();
  assert.equal(interrupted.statusCode, 503, interrupted.body);
  const narrowed = await review();
  assert.deepEqual(narrowed.approved, prior.approved);
  const reapproved = await change(narrowed.version, installations);
  assert.equal(reapproved.statusCode, 200, reapproved.body);
  const attempt = removing.mock.calls[0]!.arguments;
  await assert.rejects(
    replace(attempt[0], attempt[1], attempt[2], attempt[3], attempt[4], t.signal),
    { reason: "stale" },
  );
  assert.equal(
    (await client.getSecret(workspace, secret.name, t.signal))?.allowedEndpoints.length,
    2,
  );

  // Interrupt only the database connection committing the new receipt. The
  // Gateway now has the third URL but OCC cannot use it until a fresh review.
  issuer.installations.push({
    ...original,
    id: 43,
    target_id: 3,
    account: { ...original.account, id: 3, login: "third" },
  });
  const next = await review();
  const interrupt = t.mock.method(
    operator,
    "setSecretRefreshUse",
    async (...args: Parameters<typeof replace>) => {
      const result = await replace(...args);
      proxy.arm({ pauseCommit: true });
      return result;
    },
  );
  const pending = change(next.version, next.installations);
  await Promise.race([
    waitFor("endpoint receipt COMMIT", () => proxy.commitPaused || undefined),
    pending.then((response) => assert.fail(`Save returned ${response.statusCode} before COMMIT`)),
  ]);
  proxy.abandonCommit();
  const failed = await pending;
  interrupt.mock.restore();
  assert.ok(failed.statusCode >= 500, failed.body);
  await proxy.waitForHeldSessionEnd(pool);
  const remote = await client.getSecret(workspace, secret.name, t.signal);
  assert.equal(remote?.id, secret.id);
  assert.equal(remote?.allowedEndpoints.length, 3);
  const retry = await review();
  assert.equal(retry.approved.length, 2);
  assert.equal((await inject("GET", path + "/43/repositories")).statusCode, 409);
  const recovered = await change(retry.version, retry.installations);
  assert.equal(recovered.statusCode, 200, recovered.body);
  assert.deepEqual(recovered.json().data.allowedTokenUrls, remote?.allowedEndpoints);
  assert.equal(
    (await client.getSecret(workspace, secret.name, t.signal))?.resourceVersion,
    remote?.resourceVersion,
  );
  assert.equal((await review()).approved.length, 3);
}
