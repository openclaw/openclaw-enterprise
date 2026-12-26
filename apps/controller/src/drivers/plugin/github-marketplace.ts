import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { PluginPackageInspectionError } from "@openclaw-enterprise/contracts";
import { repositorySource, commitPattern } from "./github-source.ts";
import { MARKETPLACE_INDEX_PATHS } from "./import-package.ts";
import { readGithubSnapshot, maxDownloadBytes, maxInflatedBytes } from "./github-snapshot.ts";

interface GithubMarketplaceSource {
  readonly repositoryUrl: string;
  readonly listOnly?: boolean;
  readonly marketplaceEntries?: readonly string[];
  readonly ref?: string;
  readonly commit?: string;
}

function invalid(reason: string): never {
  throw new PluginPackageInspectionError(reason);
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

/** Read one pinned snapshot and materialize only the requested packages. */
export async function fetchGithubMarketplace(input: GithubMarketplaceSource, signal?: AbortSignal) {
  const { slug, ref, indexPath } = repositorySource(input, MARKETPLACE_INDEX_PATHS);

  const timeout = AbortSignal.timeout(45_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const selection = { ...input, ...(indexPath && { indexPath }) };
  try {
    const target = input.commit ?? ref;
    const first = await readGithubSnapshot(
      await download(slug, target, deadline),
      selection,
      commitPattern.test(target) ? target : undefined,
    );
    // Packages can sort before the index. Retry once at the same commit with all
    // selected roots, sharing the original deadline.
    const snapshot =
      "retryRoots" in first
        ? await readGithubSnapshot(
            await download(slug, first.commit, deadline),
            selection,
            first.commit,
            first.retryRoots,
          )
        : first;
    const { commit, archive } = snapshot;
    if (!archive) {
      invalid("The GitHub marketplace changed while reading the selected entry.");
    }
    deadline.throwIfAborted();
    const sourceUrl = `https://github.com/${slug}/tree/${commit}`;
    const budget = { remaining: maxInflatedBytes };
    // Listing does not fetch child repositories. Selected entries share the request deadline
    // and one expanded-byte allowance, even when a marketplace points to many repositories.
    const resolve = async (name = "") => {
      const source = "external" in snapshot ? snapshot.external?.get(name) : undefined;
      if (!source) {
        return archive(name);
      }
      if (budget.remaining <= 0) {
        invalid("The selected GitHub packages exceed 128 MiB when unpacked.");
      }
      try {
        const child = await readGithubSnapshot(
          await download(source.slug, source.ref, deadline),
          { child: { source, marketplace: sourceUrl, budget } },
          commitPattern.test(source.ref) ? source.ref : undefined,
        );
        if (!child.archive) {
          invalid("The referenced repository did not contain a plugin.");
        }
        return await child.archive();
      } catch (error) {
        return failed(error, deadline);
      }
    };
    return { archive: resolve, commit, sourceUrl };
  } catch (error) {
    return failed(error, deadline);
  }
}

function failed(error: unknown, deadline: AbortSignal): never {
  if (error instanceof PluginPackageInspectionError) {
    throw error;
  }
  invalid(
    deadline.aborted
      ? "The GitHub download was cancelled or timed out."
      : "The GitHub download did not complete.",
  );
}
