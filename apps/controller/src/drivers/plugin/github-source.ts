import { PluginPackageInspectionError } from "@openclaw-enterprise/contracts";

export const commitPattern = /^[0-9a-f]{40}$/;

function invalid(reason: string): never {
  throw new PluginPackageInspectionError(reason);
}

function validRef(value: string) {
  return (
    /^[A-Za-z0-9_][A-Za-z0-9_.+@/-]{0,254}$/.test(value) &&
    !value.includes("..") &&
    value
      .split("/")
      .every(
        (part) => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"),
      )
  );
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
  let folder: string | undefined;
  let fullRef: string | undefined;
  if (match[3]?.toLowerCase() === "blob" && urlRef !== undefined) {
    const suffix = indexPaths.find((path) => urlRef?.endsWith("/" + path));
    if (!suffix) {
      invalid("Use the GitHub file URL of a supported marketplace.json.");
    }
    indexPath = suffix;
    urlRef = urlRef.slice(0, -suffix.length - 1);
  } else if (indexPaths.length && urlRef?.includes("/") && urlRef !== ref) {
    // A pasted tree URL has no delimiter between a slash-containing ref and a
    // folder. Honor an explicit ref, otherwise try the exact ref before splitting.
    const prefix = ref ?? urlRef.split("/", 1)[0]!;
    if (!urlRef.startsWith(prefix + "/") || /[?#]/.test(urlRef)) {
      invalid("The selected ref differs from the GitHub URL.");
    }
    if (!ref && !commit && !commitPattern.test(prefix) && validRef(urlRef)) {
      fullRef = urlRef;
    }
    try {
      folder = decodeURIComponent(urlRef.slice(prefix.length + 1));
    } catch {
      invalid("The GitHub folder path is not a valid URL path.");
    }
    urlRef = prefix;
  }
  if (ref !== undefined && urlRef !== undefined && ref !== urlRef) {
    invalid("The selected ref differs from the GitHub URL.");
  }
  const selected = ref ?? urlRef ?? "HEAD";
  if (!validRef(selected)) {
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
    treeLink: match[3]?.toLowerCase() === "tree",
    folder,
    fullRef,
    ...(indexPath === undefined ? {} : { indexPath }),
  };
}
