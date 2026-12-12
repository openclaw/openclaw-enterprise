import { PluginPackageInspectionError } from "@openclaw-enterprise/contracts";

export const commitPattern = /^[0-9a-f]{40}$/;

function invalid(reason: string): never {
  throw new PluginPackageInspectionError(reason);
}

export function repositorySource(
  { repositoryUrl, ref, commit }: { repositoryUrl: string; ref?: string; commit?: string },
  indexPaths: readonly string[] = [],
) {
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
    const suffix = indexPaths.find((path) => urlRef?.endsWith("/" + path));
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
  return {
    slug: `${match[1]}/${repository}`,
    ref: selected,
    ...(indexPath === undefined ? {} : { indexPath }),
  };
}
