import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  cleanEnvironment,
  run,
  temporaryDirectory,
} from "../fixtures/repository-credentials/process.ts";
import { sharedRsaPrivateKeyPem } from "../fixtures/repository-credentials/shared-keys.ts";
import { createGitHubAppRepositoryObserver } from "../helpers/github-app-observer.ts";
import { listen } from "../helpers/listen.ts";
import {
  PublicationFailure,
  reportsPullRequestLink,
  runNativePullRequestProofs,
} from "../helpers/openshell-token-service-pull-request.ts";
import { cleanupRepositoryJourney } from "../helpers/repository-remote-cleanup.ts";

const repository = "fixture-owner/fixture-repository";
const repositoryId = 789;
const branch = "qa/run";
const branchRef = `refs/heads/${branch}`;
const unrelatedRef = "refs/heads/unrelated";
const file = "proof.txt";
const content = "Repository write proof\n";
const marker = "QA repository write marker";
const commitMessage = "Installed credential proof";
const token = "fixture-observer-token";
const gitEnv = cleanEnvironment({ GIT_CONFIG_GLOBAL: "/dev/null" });

async function requestJson(request: IncomingMessage): Promise<unknown> {
  const body: AsyncIterable<unknown, unknown, unknown> = request;
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    assert.ok(Buffer.isBuffer(chunk), "expected HTTP body bytes");
    chunks.push(chunk);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return parsed;
}

async function cleanupFixture(
  t: TestContext,
  {
    pullNumber = 42,
    pullMarker = marker,
    concurrentWrite = false,
    publication,
    convertBeforeClose = false,
    missingDraft = false,
    resetToBase = false,
  }: {
    pullNumber?: number | string;
    pullMarker?: string;
    concurrentWrite?: boolean;
    publication?: "not attempted" | { title: string; number: number | undefined };
    convertBeforeClose?: boolean;
    missingDraft?: boolean;
    resetToBase?: boolean;
  } = {},
) {
  const directory = await temporaryDirectory(t, "qa-repository-cleanup-");
  const bare = join(directory, "remote.git");
  const checkout = join(directory, "checkout");
  await run("git", ["init", "--bare", "--object-format=sha1", bare], { env: gitEnv });
  await run("git", ["init", "--object-format=sha1", checkout], { env: gitEnv });

  async function git(cwd: string, ...args: string[]): Promise<string> {
    return (await run("git", args, { cwd, env: gitEnv })).stdout;
  }
  await git(bare, "config", "maintenance.auto", "false");
  await git(checkout, "config", "user.name", "Cleanup Fixture");
  await git(checkout, "config", "user.email", "cleanup@example.test");
  await git(checkout, "commit", "--allow-empty", "-m", "Fixture base");
  const baseSha = (await git(checkout, "rev-parse", "HEAD")).trim();
  await writeFile(join(checkout, file), content);
  await git(checkout, "add", file);
  await git(checkout, "commit", "-m", commitMessage);
  const ownedSha = (await git(checkout, "rev-parse", "HEAD")).trim();
  await git(checkout, "push", bare, `HEAD:${branchRef}`, `${baseSha}:${unrelatedRef}`);
  await git(checkout, "commit", "--allow-empty", "-m", "Concurrent update");
  const newerSha = (await git(checkout, "rev-parse", "HEAD")).trim();
  if (resetToBase) {
    await git(bare, "update-ref", branchRef, baseSha, ownedSha);
  }

  async function remoteSha(ref: string): Promise<string | undefined> {
    const { code, stdout } = await run("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd: bare,
      env: gitEnv,
      allowFailure: true,
    });
    if (code === 1) {
      return undefined;
    }
    assert.equal(code, 0, "read exact remote ref");
    return stdout.trim();
  }

  await writeFile(
    join(directory, "registry.json"),
    JSON.stringify({
      version: 1,
      appId: "123",
      githubInstallationId: "456",
      repositories: [{ repository, repositoryId: String(repositoryId) }],
    }),
    { mode: 0o600 },
  );
  await writeFile(join(directory, "private-key.pem"), sharedRsaPrivateKeyPem(), { mode: 0o600 });

  let pullState = "open";
  let pushCount = 0;
  let refReads = 0;
  let closeRequests = 0;
  const server = createServer(async (request, response) => {
    const respond = (status: number, data: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(data));
    };
    try {
      if (request.method === "POST" && request.url === "/app/installations/456/access_tokens") {
        assert.deepEqual(await requestJson(request), {
          repository_ids: [repositoryId],
          permissions: { contents: "write", pull_requests: "write" },
        });
        respond(201, {
          token,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { contents: "write", pull_requests: "write" },
          repositories: [{ id: repositoryId, full_name: repository }],
        });
        return;
      }
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const url = new URL(request.url ?? "", "http://127.0.0.1");
      const prefix = `/repos/${repository}/`;
      assert.ok(url.pathname.startsWith(prefix), "expected scoped repository request");
      const path = url.pathname.slice(prefix.length);

      const pull = {
        number: pullNumber,
        body: pullMarker,
        title: "Test draft",
        draft: !(convertBeforeClose && path === "pulls/42"),
        html_url: `https://github.com/${repository}/pull/42`,
        head: { ref: branch, sha: ownedSha, repo: { id: repositoryId } },
        base: { ref: "main", repo: { id: repositoryId } },
        state: pullState,
      };
      if (request.method === "PATCH" && path === "pulls/42") {
        closeRequests++;
        assert.deepEqual(await requestJson(request), { state: "closed" });
        pullState = "closed";
        respond(200, { ...pull, state: pullState });
        return;
      }
      assert.equal(request.method, "GET");
      if (path === "pulls") {
        assert.equal(url.searchParams.get("head"), `fixture-owner:${branch}`);
        assert.equal(url.searchParams.get("state"), "all");
        respond(200, missingDraft ? [] : [pull]);
      } else if (path === "pulls/42") {
        respond(200, pull);
      } else if (path === `git/ref/heads/${branch}`) {
        refReads++;
        const sha = await remoteSha(branchRef);
        respond(sha ? 200 : 404, sha ? { object: { sha } } : {});
      } else if (path === `commits/${ownedSha}`) {
        // Derive ownership evidence independently from Git objects on the remote.
        const parents = (await git(bare, "show", "-s", "--format=%P", ownedSha)).trim();
        const message = (await git(bare, "show", "-s", "--format=%B", ownedSha)).trimEnd();
        const changes = (
          await git(bare, "diff-tree", "--no-commit-id", "--name-status", "-r", ownedSha)
        ).trim();
        const files = changes.split("\n").map((change) => {
          const [status, filename] = change.split("\t");
          return { filename, status: status === "A" ? "added" : status };
        });
        respond(200, {
          parents: parents
            .split(" ")
            .filter(Boolean)
            .map((parent) => ({ sha: parent })),
          commit: { message },
          files,
        });
      } else if (path === `contents/${file}`) {
        assert.equal(url.searchParams.get("ref"), ownedSha);
        const bytes = await git(bare, "show", `${ownedSha}:${file}`);
        respond(200, { content: Buffer.from(bytes, "utf8").toString("base64") });
      } else {
        respond(404, {});
      }
    } catch (error) {
      t.diagnostic(String(error));
      respond(500, { message: "fixture request failed" });
    }
  });
  const port = await listen(t, server);
  const observe = await createGitHubAppRepositoryObserver({
    inputDirectory: directory,
    repository,
    githubApiOrigin: `http://127.0.0.1:${port}`,
    run: async (command, args, options) => {
      const githubRemote = `https://github.com/${repository}.git`;
      if (args.includes("push")) {
        assert.ok(args.includes(githubRemote), "observer push must target the fixture repository");
        pushCount++;
        if (concurrentWrite) {
          assert.equal(refReads, 2, "advance the ref after the final REST observation");
          await git(checkout, "push", bare, `${newerSha}:${branchRef}`);
        }
      } else {
        assert.deepEqual(args, ["check-ref-format", branchRef]);
      }
      // Redirect only the transport target. Stock Git receives the observer's actual refspec and lease.
      const localArgs = args.map((arg) => (arg === githubRemote ? bare : arg));
      const result = await run(command, localArgs, {
        cwd: checkout,
        env: gitEnv,
        timeout: options?.timeout,
        allowFailure: true,
      });
      if (result.code !== 0) {
        throw new Error(`Git exited ${result.code}: ${result.stdout}`);
      }
    },
  });
  return {
    cleanup: () =>
      cleanupRepositoryJourney({
        observe,
        repository,
        repositoryId,
        branch,
        base: "main",
        baseSha,
        file,
        content,
        marker,
        commitMessage,
        readOnly: false,
        ...(publication && { publication }),
      }),
    ownedSha,
    newerSha,
    baseSha,
    remoteSha,
    mutationCounts: () => ({ closeRequests, pushCount }),
  };
}

test("repository cleanup reconciles an unknown write and removes only the owned ref", async (t) => {
  const fixture = await cleanupFixture(t);
  // The write reached Git, but the task result never provided an expected SHA.
  assert.equal(await fixture.remoteSha(branchRef), fixture.ownedSha);
  await fixture.cleanup();

  assert.deepEqual(fixture.mutationCounts(), { closeRequests: 1, pushCount: 1 });
  assert.equal(await fixture.remoteSha(branchRef), undefined);
  assert.equal(await fixture.remoteSha(unrelatedRef), fixture.baseSha);
});

test("repository cleanup retains the ref and PR on ownership mismatch", async (t) => {
  const fixture = await cleanupFixture(t, { pullMarker: "different run" });
  await assert.rejects(fixture.cleanup(), { code: "ERR_ASSERTION" });

  assert.deepEqual(fixture.mutationCounts(), { closeRequests: 0, pushCount: 0 });
  assert.equal(await fixture.remoteSha(branchRef), fixture.ownedSha);
  assert.equal(await fixture.remoteSha(unrelatedRef), fixture.baseSha);
});

test("repository cleanup rejects a malformed PR number before mutation", async (t) => {
  // A numeric string would resolve to the same REST path as the number 42.
  const fixture = await cleanupFixture(t, { pullNumber: "42" });
  await assert.rejects(fixture.cleanup(), /invalid GitHub PR number/);

  assert.deepEqual(fixture.mutationCounts(), { closeRequests: 0, pushCount: 0 });
  assert.equal(await fixture.remoteSha(branchRef), fixture.ownedSha);
});

test("repository cleanup preserves a concurrent ref update when Git refuses its stale lease", async (t) => {
  const fixture = await cleanupFixture(t, { concurrentWrite: true });
  await assert.rejects(fixture.cleanup(), /stale info/);

  assert.deepEqual(fixture.mutationCounts(), { closeRequests: 1, pushCount: 1 });
  assert.equal(await fixture.remoteSha(branchRef), fixture.newerSha);
  assert.equal(await fixture.remoteSha(unrelatedRef), fixture.baseSha);
});

// Each disposable remote already has a branch and a draft, just as GitHub can
// after accepting a request whose reply never reaches the caller.
async function publicationPair(
  t: TestContext,
  { foreignCurl = false, convertBeforeClose = false } = {},
) {
  const curl = await cleanupFixture(t, {
    publication: { title: "Test draft", number: 42 },
    convertBeforeClose,
    ...(foreignCurl && { pullMarker: "another owner" }),
  });
  const goal = await cleanupFixture(t, { publication: { title: "Test draft", number: 42 } });
  const lost = new DOMException("private publication reply", "TimeoutError");
  let detached = false;
  const turns: string[] = [];

  function run(fail?: "curl" | "goal" | "prepare goal", stopError?: Error) {
    const proofs = (
      [
        ["curl", curl],
        ["goal", goal],
      ] as const
    ).map(([label, remote]) => async () => {
      if (label === "goal" && fail === "prepare goal") {
        throw lost;
      }
      return {
        label,
        phase: "Publish",
        publish: async () => {
          turns.push(label);
          if (fail === label) {
            throw lost;
          }
        },
        cleanup: async () => {
          assert.ok(detached, "wait for confirmed Stop and Provider detachment before cleanup");
          await remote.cleanup();
        },
      };
    });
    return runNativePullRequestProofs(t, proofs, async () => {
      turns.push("stop");
      if (stopError) {
        throw stopError;
      }
      // Require the caller to await confirmation, not just submit Stop.
      await Promise.resolve();
      detached = true;
    });
  }

  async function check(remote: typeof curl, retained: boolean) {
    const count = retained ? 0 : 1;
    assert.deepEqual(remote.mutationCounts(), { closeRequests: count, pushCount: count });
    assert.equal(await remote.remoteSha(branchRef), retained ? remote.ownedSha : undefined);
  }
  return {
    run,
    lost,
    turns,
    checkRetained: async (names: readonly ("curl" | "goal")[]) => {
      await check(curl, names.includes("curl"));
      await check(goal, names.includes("goal"));
    },
  };
}

test("OpenShell reconciles each attempted draft after detachment, including lost replies", async (t) => {
  for (const [failure, turns, retained] of [
    [undefined, ["curl", "goal", "stop"], []],
    ["curl", ["curl", "stop"], ["goal"]],
    ["prepare goal", ["curl", "stop"], ["goal"]],
    ["goal", ["curl", "goal", "stop"], []],
  ] as const) {
    const pair = await publicationPair(t);
    if (failure) {
      await assert.rejects(
        pair.run(failure),
        (error) => error instanceof PublicationFailure && error.errors[0] === pair.lost,
      );
    } else {
      await pair.run();
    }
    assert.deepEqual(pair.turns, turns);
    await pair.checkRetained(retained);
  }
});

test("OpenShell retains both branches if Stop or Provider detachment is uncertain", async (t) => {
  for (const failure of [undefined, "goal"] as const) {
    const pair = await publicationPair(t);
    const uncertain = new Error(failure ? "Provider still attached" : "Stop reply lost");
    await assert.rejects(pair.run(failure, uncertain), (error) => {
      assert.ok(error instanceof PublicationFailure);
      assert.deepEqual(error.errors, failure ? [pair.lost, uncertain] : [uncertain]);
      assert.match(error.message, /curl/);
      assert.match(error.message, /goal/);
      return true;
    });
    await pair.checkRetained(["curl", "goal"]);
  }
});

test("OpenShell retains a foreign draft without losing the other cleanup or the proof error", async (t) => {
  const pair = await publicationPair(t, { foreignCurl: true });
  await assert.rejects(pair.run("goal"), (error) => {
    assert.ok(error instanceof PublicationFailure);
    assert.equal(error.errors[0], pair.lost);
    assert.ok(error.errors[1] instanceof Error);
    assert.match(error.message, /Publish on goal .*timed out/);
    assert.match(error.message, /Reconcile curl .*evidence check failed/);
    assert.doesNotMatch(error.message, /private publication reply|another owner/);
    return true;
  });
  await pair.checkRetained(["curl"]);
});

test("OpenShell leaves a draft converted to Ready between list and close untouched", async (t) => {
  const pair = await publicationPair(t, { convertBeforeClose: true });
  await assert.rejects(pair.run(), /Reconcile curl .*draft changed/);
  await pair.checkRetained(["curl"]);
});

test("OpenShell reconciles a lost file write only while the exact prepared commit is visible", async (t) => {
  const visible = await cleanupFixture(t, { publication: "not attempted", missingDraft: true });
  await visible.cleanup();
  assert.equal(await visible.remoteSha(branchRef), undefined);

  const reset = await cleanupFixture(t, {
    publication: "not attempted",
    missingDraft: true,
    resetToBase: true,
  });
  await assert.rejects(reset.cleanup(), /prepared commit missing/);
  assert.deepEqual(reset.mutationCounts(), { closeRequests: 0, pushCount: 0 });
  assert.equal(await reset.remoteSha(branchRef), reset.baseSha);
});

test("OpenShell retains the branch when the PR list disagrees with the publication attempt", async (t) => {
  for (const [options, reason] of [
    [{ publication: "not attempted" }, /unexpected pull request before publication/],
    [
      { publication: { title: "Test draft", number: undefined }, missingDraft: true },
      /draft missing or ambiguous/,
    ],
    [{ publication: { title: "Test draft", number: 41 } }, /draft changed/],
  ] as const) {
    const fixture = await cleanupFixture(t, options);
    await assert.rejects(fixture.cleanup(), reason);
    assert.deepEqual(fixture.mutationCounts(), { closeRequests: 0, pushCount: 0 });
    assert.equal(await fixture.remoteSha(branchRef), fixture.ownedSha);
  }

  const visible = await cleanupFixture(t, {
    publication: { title: "Test draft", number: undefined },
  });
  await visible.cleanup();
  assert.deepEqual(visible.mutationCounts(), { closeRequests: 1, pushCount: 1 });
  assert.equal(await visible.remoteSha(branchRef), undefined);
});

test("OpenShell requires the complete draft link in the goal reply", () => {
  const link = `https://github.com/${repository}/pull/42`;
  for (const reply of [`Created ${link}.`, `[draft](${link})`, `<${link}>`, `**${link}**`]) {
    assert.ok(reportsPullRequestLink(reply, link));
  }
  for (const reply of [`${link}0`, `[draft](${link}0)`, `[${link}](${link}0)`, `${link}/files`]) {
    assert.equal(reportsPullRequestLink(reply, link), false);
  }
});
