import type { RequestHead } from "../../../access/backend-contracts.ts";

export type Route = Readonly<{
  kind: "git-discovery" | "git-fetch" | "git-push";
  effect: "read" | "write";
  target: string;
}>;

interface ParsedTarget {
  readonly path: string;
  readonly query: string;
}

function parseTarget(raw: string, limit: number): ParsedTarget | undefined {
  if (
    Buffer.byteLength(raw) > limit ||
    !/^\/[\x21-\x7e]*$/.test(raw) ||
    /[\\#]/.test(raw) ||
    raw.startsWith("//")
  ) {
    return;
  }
  const split = raw.indexOf("?");
  const path = split < 0 ? raw : raw.slice(0, split);
  const query = split < 0 ? "" : raw.slice(split + 1);
  // A bare "?" would give one route two targets.
  if (
    (split >= 0 && query === "") ||
    path.includes("%") ||
    path.split("/").some((piece) => piece === "." || piece === "..") ||
    query.includes("?") ||
    /%(?![0-9A-Fa-f]{2})/.test(query)
  ) {
    return;
  }
  return { path, query };
}

export function classifyGitRoute(
  head: RequestHead,
  { repository, targetBytes }: Readonly<{ repository: string; targetBytes: number }>,
): Route | undefined {
  const target = parseTarget(head.rawTarget, targetBytes);
  if (!target) {
    return;
  }
  const { path, query } = target;
  const parts = /^\/([^/]+\/[^/]+)\/(.*)$/.exec(path);
  const identity = repository.toLowerCase();
  const requested = parts?.[1]?.toLowerCase();
  // Compare both spellings with the admitted identity; a literal .git name keeps its suffix.
  if (requested !== identity && requested !== `${identity}.git`) {
    return;
  }
  const endpoint = parts![2];
  const git = `/${repository}.git/`;
  if (head.headers["git-protocol"] !== undefined && head.headers["git-protocol"] !== "version=2") {
    return;
  }
  if (
    endpoint === "info/refs" &&
    head.method === "GET" &&
    (query === "service=git-upload-pack" || query === "service=git-receive-pack")
  ) {
    return {
      kind: "git-discovery",
      effect: query.includes("receive") ? "write" : "read",
      target: `${git}info/refs?${query}`,
    };
  }
  if (query || head.method !== "POST") {
    return;
  }
  if (
    endpoint === "git-upload-pack" &&
    head.headers["content-type"] === "application/x-git-upload-pack-request"
  ) {
    return { kind: "git-fetch", effect: "read", target: `${git}git-upload-pack` };
  }
  if (
    endpoint === "git-receive-pack" &&
    head.headers["content-type"] === "application/x-git-receive-pack-request"
  ) {
    return { kind: "git-push", effect: "write", target: `${git}git-receive-pack` };
  }
  return;
}
