import { posix } from "node:path";
import type { PluginPresentation } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";

type Fields = Record<string, unknown>;
type Files = ReadonlyMap<string, { bytes: Buffer }>;

const imageTypes = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".svg", "image/svg+xml"],
]);

// The archive map contains only validated relative paths. An exact lookup never
// resolves a URL, traverses a parent directory or reads from the host filesystem.
export function imagePath(dir: string, value: unknown) {
  if (typeof value !== "string" || !imageTypes.has(posix.extname(value).toLowerCase())) {
    return undefined;
  }
  return dir + value.replace(/^(?:\.\/)+/u, "");
}

function text(value: unknown, limit = 4096) {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    value.includes("\0") ||
    /\p{Cs}/u.test(value)
  ) {
    return undefined;
  }
  return value.trim() || undefined;
}

export function pluginPresentation(
  files: Files,
  root: string,
  manifest: Fields,
  entry: Fields | undefined,
  icons: ReadonlyMap<string, string[]>,
): PluginPresentation | undefined {
  // One budget covers every reference, including repeated references to a large file.
  let remaining = 3 * 1024 * 1024;
  function image(path: string | undefined) {
    if (!path) {
      return undefined;
    }
    const bytes = files.get(path)?.bytes;
    if (!bytes?.length || bytes.length > remaining) {
      return undefined;
    }
    remaining -= bytes.length;
    const type = imageTypes.get(posix.extname(path).toLowerCase());
    return `data:${type};base64,${bytes.toString("base64")}`;
  }

  const ui = asRecord(manifest.interface) ?? {};
  const author = manifest.author ?? entry?.author;
  const displayName = text(ui.displayName ?? manifest.displayName ?? entry?.displayName);
  const developerName = text(ui.developerName ?? asRecord(author)?.name ?? author);
  const shortDescription = text(ui.shortDescription);
  const longDescription = text(ui.longDescription, 16384);
  const category = text(ui.category ?? manifest.category ?? entry?.category);
  const license = text(manifest.license ?? entry?.license);
  const website = URL.parse(text(ui.websiteURL ?? manifest.homepage ?? entry?.homepage) ?? "");
  const logo =
    image(imagePath(root, ui.logo ?? manifest.icon ?? entry?.icon)) ??
    image(imagePath(root, ui.composerIcon));
  const logoDark = logo ? undefined : image(imagePath(root, ui.logoDark));
  const skillIcons: Record<string, string> = {};
  for (const [name, paths] of icons) {
    for (const path of paths) {
      const icon = image(path);
      if (icon) {
        skillIcons[name] = icon;
        break;
      }
    }
  }
  const prompts = (Array.isArray(ui.defaultPrompt) ? ui.defaultPrompt : [ui.defaultPrompt])
    .map((prompt) => text(prompt))
    .filter((prompt) => prompt !== undefined);
  const screenshots = Array.isArray(ui.screenshots)
    ? [...new Set(ui.screenshots.map((path) => imagePath(root, path)))]
        .map(image)
        .filter((value) => value !== undefined)
    : [];
  const result = {
    ...(displayName && { displayName }),
    ...(developerName && { developerName }),
    ...(shortDescription && { shortDescription }),
    ...(longDescription && { longDescription }),
    ...(category && { category }),
    ...(license && { license }),
    ...(website?.protocol === "https:" &&
      !website.username &&
      !website.password && { websiteUrl: website.href }),
    ...(logo && { logo }),
    ...(logoDark && { logoDark }),
    ...(screenshots.length && { screenshots }),
    ...(prompts.length && { prompts }),
    ...(Object.keys(skillIcons).length && { skillIcons }),
  };
  return Object.keys(result).length ? result : undefined;
}
