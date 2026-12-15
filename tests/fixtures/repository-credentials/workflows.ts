import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { runNativeGit, type CredentialClientFixture } from "./clients.ts";

export async function exerciseGit(
  t: TestContext,
  fixture: Pick<CredentialClientFixture, "clientDirectory" | "opened"> & {
    git: Pick<CredentialClientFixture["git"], "ref">;
  },
) {
  const client = await runNativeGit(t, fixture);
  const checkout = join(client.directory, "checkout");
  await client.git(["clone", fixture.opened.client.gitRemote, checkout]);
  await client.git(["fetch", "origin"], { cwd: checkout });
  await client.git(["switch", "existing-branch"], { cwd: checkout });
  assert.equal(
    (await client.git(["branch", "--show-current"], { cwd: checkout })).stdout.trim(),
    "existing-branch",
  );
  await client.git(["config", "user.name", "Agent fixture"], { cwd: checkout });
  await client.git(["config", "user.email", "agent@example.test"], { cwd: checkout });
  await writeFile(join(checkout, "change.txt"), "Agent change\n");
  await client.git(["add", "change.txt"], { cwd: checkout });
  await client.git(["commit", "-m", "Agent fixture change"], { cwd: checkout });
  await client.git(["mv", "change.txt", "renamed.txt"], { cwd: checkout });
  assert.equal(await readFile(join(checkout, "renamed.txt"), "utf8"), "Agent change\n");
  await client.git(["commit", "-m", "Move fixture file"], { cwd: checkout });
  await client.git(["rm", "renamed.txt"], { cwd: checkout });
  await client.git(["commit", "-m", "Remove fixture file"], { cwd: checkout });
  assert.equal(
    (await client.git(["ls-files", "change.txt", "renamed.txt"], { cwd: checkout })).stdout,
    "",
  );
  const commit = (await client.git(["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
  await client.git(["push", "origin", "HEAD:refs/heads/agent-feature"], { cwd: checkout });
  assert.equal(await fixture.git.ref("refs/heads/agent-feature"), commit);
  return { client, checkout };
}
