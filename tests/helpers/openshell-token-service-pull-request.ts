import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";

import { asRecord } from "../../packages/utils/src/index.ts";
import { createGitHubAppRepositoryObserver } from "./github-app-observer.ts";
import { runQaCommand } from "./qa-command.ts";
import { cleanupRepositoryJourney } from "./repository-remote-cleanup.ts";
import { waitFor } from "./wait-for.ts";

type PullRequestProof = {
  label: string;
  readonly phase: string;
  publish: () => Promise<void>;
  cleanup: () => Promise<void>;
};

// The test reporter displays the outer message. Keep raw provider and assertion
// details off that surface, including when more than one operation fails.
export class PublicationFailure extends Error {
  #errors: unknown[];

  constructor(messages: string[], errors: unknown[]) {
    super(messages.join(". "));
    this.#errors = errors;
  }

  get errors(): readonly unknown[] {
    return this.#errors;
  }
}

function reason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") {
      return "timed out";
    }
    if (error.name === "AbortError") {
      return "aborted";
    }
    const status = /^GitHub (GET|POST|PUT|PATCH) returned ([1-5][0-9]{2})$/.exec(error.message);
    if (status) {
      return `GitHub ${status[1]} returned HTTP ${status[2]}`;
    }
    for (const refusal of [
      "draft changed",
      "unexpected pull request before publication",
      "draft missing or ambiguous",
      "prepared commit missing",
      "branch creation unconfirmed",
    ]) {
      if (error.message === refusal) {
        return refusal;
      }
    }
    if (error instanceof assert.AssertionError) {
      return "evidence check failed";
    }
  }
  return "operation did not confirm success";
}

export async function runNativePullRequestProofs(
  t: TestContext,
  proofs: readonly (() => Promise<PullRequestProof>)[],
  stopAndDetach: () => Promise<void>,
) {
  const pending: PullRequestProof[] = [];
  const failures: unknown[] = [];
  const messages: string[] = [];
  function failed(stage: string, error: unknown) {
    failures.push(error);
    messages.push(`${stage} (${reason(error)})`);
  }
  for (const prepare of proofs) {
    let proof: PullRequestProof | undefined;
    try {
      proof = await prepare();
      // A lost reply can hide even the first write. Record ownership before publishing.
      t.diagnostic(`Publication branch ${proof.label}`);
      pending.push(proof);
      await proof.publish();
    } catch (error) {
      failed(
        proof ? `${proof.phase} on ${proof.label}` : `Prepare proof ${pending.length + 1}`,
        error,
      );
      break;
    }
  }

  // Both turns use the same Agent. Neither branch is safe to clean while it can write.
  try {
    await stopAndDetach();
  } catch (error) {
    const retained = pending.map(({ label }) => label).join(", ") || "none";
    failed(`Stop or Provider detachment unconfirmed. Retained branches (${retained})`, error);
    throw new PublicationFailure(messages, failures);
  }
  for (const proof of pending) {
    try {
      await proof.cleanup();
    } catch (error) {
      failed(`Reconcile ${proof.label}`, error);
    }
  }
  if (failures.length) {
    throw new PublicationFailure(messages, failures);
  }
}

export function reportsPullRequestLink(reply: string, link: string): boolean {
  const forms = [link, `*${link}*`, `**${link}**`];
  const words = reply.split(/[\s<>()`"']+/u);
  return words.some((word) => forms.includes(word.replace(/[.,;:!?]$/u, "")));
}

export async function prepareNativePullRequest({
  repository,
  repositoryId,
  inputDirectory,
  chat,
  observePublication,
  open,
}: {
  repository: string;
  repositoryId: string;
  inputDirectory: string;
  chat: (prompt: string) => Promise<string>;
  observePublication: (turn: () => Promise<void>) => Promise<void>;
  /** Opens the pull request with a given client instead of asking the Agent for the goal. */
  open?: (pull: { branch: string; base: string; title: string; body: string }) => Promise<void>;
}): Promise<PullRequestProof> {
  const observe = await createGitHubAppRepositoryObserver({
    repository,
    inputDirectory,
    run: (command, args, options) =>
      runQaCommand(
        { directory: inputDirectory, stateDirectory: inputDirectory, env: process.env },
        command,
        args,
        { ...options, env: { ...process.env, ...options?.env } },
      ),
  });
  const remote = asRecord((await observe("GET")).data);
  assert.equal(String(remote?.id), repositoryId);
  assert.equal(String(remote?.full_name).toLowerCase(), repository);
  const base = remote?.default_branch;
  assert.ok(
    typeof base === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(base) &&
      !base.includes(".."),
    "The disposable repository must use an ordinary default branch name.",
  );
  const baseRef = await observe("GET", `git/ref/heads/${encodeURIComponent(base)}`);
  const baseSha = asRecord(asRecord(baseRef.data)?.object)?.sha;
  assert.ok(typeof baseSha === "string" && /^[a-f0-9]{40}$/.test(baseSha));

  const branch = `oce-pr-proof-${randomUUID()}`;
  const refPath = `git/ref/heads/${branch}`;
  const file = `${branch}.txt`;
  const content = `Disposable pull request proof ${branch}\n`;
  const title = `OpenClaw publication proof ${branch}`;
  const marker = `OpenClaw publication evidence ${branch}`;
  const commitMessage = `Prepare ${branch}`;
  const head = encodeURIComponent(`${repository.split("/")[0]}:${branch}`);
  const pulls = async () => {
    const result = (await observe("GET", `pulls?state=all&head=${head}`)).data;
    assert.ok(Array.isArray(result), "GitHub must return a pull request list.");
    return result;
  };
  await observe("GET", refPath, undefined, 404);
  assert.equal((await pulls()).length, 0, "The disposable branch must have no prior pull request.");

  let expectedSha: string | undefined;
  let attempted = false;
  let number: number | "ambiguous" | undefined;
  let phase = "Create branch";
  let fileWriteStarted = false;
  const publish = async () => {
    const ref = `refs/heads/${branch}`;
    const created = asRecord((await observe("POST", "git/refs", { ref, sha: baseSha }, 201)).data);
    assert.ok(created?.ref === ref && asRecord(created.object)?.sha === baseSha);
    // Prepare a real diff outside the Agent turn. The only Agent action is opening the PR.
    phase = "Write proof file";
    fileWriteStarted = true;
    const seeded = await observe(
      "PUT",
      `contents/${file}`,
      { message: commitMessage, content: Buffer.from(content).toString("base64"), branch },
      201,
    );
    const sha = asRecord(asRecord(seeded.data)?.commit)?.sha;
    assert.ok(typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) && sha !== baseSha);
    expectedSha = sha;
    phase = open ? "Confirm curl publication" : "Confirm goal publication";
    let reply = "";
    await observePublication(async () => {
      // A lost reply after this point may hide an accepted request.
      attempted = true;
      if (open) {
        await open({ branch, base, title, body: marker });
        return;
      }
      reply = await chat(
        `Open a draft pull request in ${repository} from branch ${branch} into ${base}. ` +
          `Use the title "${title}" and the exact body "${marker}". Return the pull request link.`,
      );
    });
    assert.ok(attempted, "Publication turn did not run");
    phase = "Verify draft";
    const observed = await waitFor(
      "GitHub observes the Agent's pull request",
      async () => {
        const rows = await pulls();
        return rows.length ? rows : undefined;
      },
      {
        intervalMs: 1_000,
        timeoutMs: 30_000,
      },
    );
    // Never adopt a later listing if the first observation was ambiguous or foreign.
    number = "ambiguous";
    assert.ok(observed.length === 1, "draft missing or ambiguous");
    const pull = asRecord(observed[0]);
    assert.ok(pull && typeof pull.number === "number" && Number.isSafeInteger(pull.number));
    const link = `https://github.com/${repository}/pull/${pull.number}`;
    assert.ok(
      pull.state === "open" &&
        pull.draft === true &&
        pull.title === title &&
        pull.body === marker &&
        pull.html_url === link,
      "GitHub must report the exact requested open draft and link.",
    );
    const pullHead = asRecord(pull.head);
    const pullBase = asRecord(pull.base);
    assert.ok(
      pullHead?.ref === branch &&
        pullHead.sha === expectedSha &&
        pullBase?.ref === base &&
        String(asRecord(pullHead.repo)?.id) === repositoryId &&
        String(asRecord(pullBase.repo)?.id) === repositoryId,
      "The PR must target the exact disposable repository, prepared commit, and base.",
    );
    number = pull.number;
    if (!open) {
      assert.ok(
        reportsPullRequestLink(reply, link),
        "The Agent must report the real GitHub pull request link.",
      );
    }
  };

  const cleanup = async () => {
    // A lost create reply proves no ownership. Once the file PUT starts,
    // a ref at the base can also be somebody else's reset.
    assert.ok(fileWriteStarted, "branch creation unconfirmed");
    assert.ok(number !== "ambiguous", "draft changed");
    await cleanupRepositoryJourney({
      observe,
      repository,
      repositoryId,
      base,
      baseSha,
      branch,
      file,
      content,
      marker,
      commitMessage,
      readOnly: false,
      publication: attempted ? { title, number } : "not attempted",
      expectedSha,
    });
  };

  return {
    label: `${repository} ${branch}`,
    get phase() {
      return phase;
    },
    publish,
    cleanup,
  };
}
