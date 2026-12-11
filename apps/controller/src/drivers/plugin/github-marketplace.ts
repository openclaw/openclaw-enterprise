import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { PluginPackageInspectionError } from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { MARKETPLACE_INDEX_PATHS } from "./import-package.ts";
import { readGithubSnapshot, maxDownloadBytes } from "./github-snapshot.ts";

interface GithubMarketplaceSource {
  readonly repositoryUrl: string;
  readonly listOnly?: boolean;
  readonly marketplaceEntry?: string;
  readonly ref?: string;
  readonly commit?: string;
  readonly archiveSha256?: string;
}

const commitPattern = /^[0-9a-f]{40}$/;

function invalid(reason: string): never {
  throw new PluginPackageInspectionError(reason);
}

export function repositorySource({
  repositoryUrl,
  ref,
  commit,
  archiveSha256,
}: GithubMarketplaceSource) {
  // Match the original text before URL parsing can normalize dot segments or backslashes.
  const match =
    repositoryUrl.length <= 1024 &&
    /^https:\/\/github\.com\/([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]{1,104})(?:\/(tree|blob)\/(.+?))?\/?$/i.exec(
      repositoryUrl,
    );
  const repository = match && match[2]?.replace(/\.git$/i, "");
  if (
    !match ||
    !repository ||
    repository.length > 100 ||
    repository === "." ||
    repository === ".."
  ) {
    invalid(
      "Use a public https://github.com/owner/repository URL, a tree URL or a marketplace.json file URL.",
    );
  }
  let urlRef = match[4];
  let indexPath: string | undefined;
  if (match[3]?.toLowerCase() === "blob" && urlRef !== undefined) {
    const suffix = MARKETPLACE_INDEX_PATHS.find((path) => urlRef?.endsWith("/" + path));
    if (!suffix) {
      invalid("Use the GitHub file URL of a supported marketplace.json.");
    }
    indexPath = suffix;
    urlRef = urlRef.slice(0, -suffix.length - 1);
  }
  if (ref !== undefined && urlRef !== undefined && ref !== urlRef) {
    invalid("The selected ref differs from the GitHub URL.");
  }
  const selected = ref ?? urlRef ?? "HEAD";
  if (
    !/^[A-Za-z0-9_][A-Za-z0-9_.+@/-]{0,254}$/.test(selected) ||
    selected.includes("..") ||
    selected
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))
  ) {
    invalid("Use a GitHub branch, tag or commit SHA.");
  }
  if (
    commit !== undefined &&
    (!commitPattern.test(commit) || (commitPattern.test(selected) && selected !== commit))
  ) {
    invalid("Use the full commit SHA returned by GitHub for the selected repository.");
  }
  if (archiveSha256 !== undefined && (!commit || !/^[a-f0-9]{64}$/.test(archiveSha256))) {
    invalid("Use the commit and archive digest returned by the preview.");
  }
  return {
    slug: `${match[1]}/${repository}`,
    ref: selected,
    ...(indexPath === undefined ? {} : { indexPath }),
  };
}

async function download(slug: string, ref: string, signal: AbortSignal) {
  // No credentials, shared agent, or redirects. The origin is never supplied by the caller.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      `https://codeload.github.com/${slug}/tar.gz/${encodeURIComponent(ref)}`,
      {
        agent: false,
        rejectUnauthorized: true,
        signal,
        headers: {
          accept: "application/octet-stream",
          "accept-encoding": "identity",
          "user-agent": "openclaw-enterprise-plugin-import",
        },
      },
      resolve,
    ).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    if (
      response.statusCode === 429 ||
      (response.statusCode === 403 && response.headers["x-ratelimit-remaining"] === "0")
    ) {
      invalid("GitHub has rate limited anonymous reads. Try again later.");
    }
    invalid("GitHub could not serve the public repository at this ref. Check the URL and ref.");
  }
  if (Number(response.headers["content-length"]) > maxDownloadBytes) {
    response.destroy();
    invalid("The GitHub archive exceeds the 64 MiB download limit.");
  }
  return response;
}

/** Resolve a moving ref only during discovery. Later reads address the reviewed commit directly. */
export async function fetchGithubMarketplace(input: GithubMarketplaceSource, signal?: AbortSignal) {
  const { slug, ref, indexPath } = repositorySource(input);
  const selection = { ...input, ...(indexPath === undefined ? {} : { indexPath }) };
  const timeout = AbortSignal.timeout(45_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const target = input.commit ?? ref;
    const first = await readGithubSnapshot(
      await download(slug, target, deadline),
      selection,
      commitPattern.test(target) ? target : undefined,
    );
    // A package may sort before its index in git archive. Re-read that exact commit once
    // with the now-known root, sharing the original deadline, to avoid a partial package.
    const { commit, archive } =
      "retryRoot" in first
        ? await readGithubSnapshot(
            await download(slug, first.commit, deadline),
            selection,
            first.commit,
            first.retryRoot,
          )
        : first;
    if (!archive) {
      invalid("The GitHub marketplace changed while reading the selected entry.");
    }
    deadline.throwIfAborted();
    const archiveSha256 = createHash("sha256").update(archive).digest("hex");
    if (input.archiveSha256 !== undefined && input.archiveSha256 !== archiveSha256) {
      throw new ResourceStateConflictError(
        "The GitHub archive differs from the preview. Review it again before publishing.",
      );
    }
    return { archive, commit, archiveSha256 };
  } catch (error) {
    if (
      error instanceof PluginPackageInspectionError ||
      error instanceof ResourceStateConflictError
    ) {
      throw error;
    }
    invalid(
      deadline.aborted
        ? "The GitHub download was cancelled or timed out."
        : "The GitHub download did not complete.",
    );
  }
}
