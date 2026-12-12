import { isAbsolute, resolve } from "node:path";

export const controlRequestBodyMaxBytes = 16_384;

export function admissionIdTimestamp(id: string): string | undefined {
  return /^([0-9]{13})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(
    id,
  )?.[1];
}

export const clientSessionFileMaxBytes = Object.freeze({
  bearer: 256,
  "client.json": 16 * 1024,
  gitconfig: 16 * 1024,
  "gh/hosts.yml": 16 * 1024,
  "gh/config.yml": 16 * 1024,
  "ca.pem": 64 * 1024,
});

export const clientGitconfig =
  "[credential]\n\thelper =\n\tuseHttpPath = true\n[http]\n\tfollowRedirects = false\n\tsslVerify = true\n";
export const clientGhConfiguration = "version: 1\nprompt: disabled\ngit_protocol: https\n";

export function renderClientGhHosts(
  client: RepositoryCredentialClientConfiguration,
  bearer: string,
): string {
  return `${JSON.stringify(client.canonicalApiHost)}:\n  api_host: ${JSON.stringify(client.apiHost)}\n  git_protocol: https\n  oauth_token: ${JSON.stringify(bearer)}\n`;
}

export const repositorySessionBearerSource = "[A-Za-z0-9_-]{43,256}";

export function matchesRepositorySessionId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Check a Unix socket path's lexical form and UTF-8 byte limit. */
export function isCanonicalUnixSocketPath(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path && Buffer.byteLength(path) <= 103;
}

export interface RepositoryCredentialClientConfiguration {
  readonly gatewayOrigin: string;
  readonly gitRemote: string;
  readonly gitUsername: string;
  readonly canonicalApiHost: string;
  readonly apiHost: string;
  readonly repository: string;
  readonly pushRefAllowlist?: readonly string[];
}

export const repositoryCredentialClientStringKeys = Object.freeze([
  "gatewayOrigin",
  "gitRemote",
  "gitUsername",
  "canonicalApiHost",
  "apiHost",
  "repository",
] as const satisfies readonly Exclude<
  keyof RepositoryCredentialClientConfiguration,
  "pushRefAllowlist"
>[]);

/** Check the canonical HTTPS gateway and its same-origin Git remote after URL parsing. */
export function isValidGitClientConnection(
  origin: URL,
  remote: URL,
  client: Pick<RepositoryCredentialClientConfiguration, "gatewayOrigin">,
): boolean {
  return (
    origin.protocol === "https:" &&
    origin.origin === client.gatewayOrigin &&
    !origin.username &&
    !origin.password &&
    !origin.search &&
    !origin.hash &&
    remote.origin === origin.origin &&
    !remote.username &&
    !remote.password &&
    !remote.search &&
    !remote.hash
  );
}

const gitClientHostPattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

/** Check the client username and hosts against the parsed gateway hostname. */
export function isValidGitClientUsernameAndHosts(
  origin: URL,
  client: Pick<
    RepositoryCredentialClientConfiguration,
    "gitUsername" | "apiHost" | "canonicalApiHost"
  >,
): boolean {
  return (
    /^[A-Za-z0-9._-]{1,128}$/.test(client.gitUsername) &&
    gitClientHostPattern.test(client.apiHost) &&
    gitClientHostPattern.test(client.canonicalApiHost) &&
    client.apiHost === origin.hostname
  );
}

/**
 * True when `value` contains a C0 control character (U+0000-U+001F) or DEL (U+007F).
 *
 * A deliberate copy of `hasControlCharacter` from `@openclaw-enterprise/utils`. The isolated
 * repository-credentials runtimes never load a workspace package: the build closures in
 * scripts/build-repository-credentials.ts reject bare specifiers, and
 * scripts/verify-repository-credentials-boundary.ts has no reviewed import for one. The
 * utils conformance suite checks that both copies flag exactly the same characters.
 */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Git's branch refname rules (check-ref-format) for one concrete `refs/heads/` ref. */
export function isWellFormedBranchRef(ref: string): boolean {
  return (
    ref.startsWith("refs/heads/") &&
    ref.length > "refs/heads/".length &&
    !hasControlCharacter(ref) &&
    !ref.includes(" ") &&
    !/[~^:?*[\\]/.test(ref) &&
    !ref.includes("..") &&
    !ref.includes("@{") &&
    !ref.endsWith(".") &&
    ref
      .split("/")
      .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const c1Control = /[\u0080-\u009f]/u;
// Characters that change how a name displays without being seen (Trojan Source,
// CVE-2021-42574): bidi controls (U+061C, U+200E-U+200F, U+202A-U+202E, U+2066-U+2069),
// zero-width and invisible characters (U+200B-U+200D, U+2060, U+FEFF) and the line and
// paragraph separators (U+2028, U+2029).
const invisibleCharacter = /[\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/u;

/** The first invisible or direction-changing code point in `value`, as `U+XXXX`, or undefined. */
function invisibleRefCharacter(value: string): string | undefined {
  const found = invisibleCharacter.exec(value);
  return found
    ? "U+" + found[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")
    : undefined;
}

/** A pushed ref's bytes read as a branch name, or the readable reason it is refused. */
export type PushedBranchRef = { readonly ref: string } | { readonly refused: string };

/**
 * A pushed destination ref exactly as Git sent its bytes, or why it is refused. It must be
 * strict UTF-8 without control characters (C0, DEL or C1), without invisible or
 * direction-changing characters, and a branch name Git's refname rules accept. Nothing is
 * normalized (no Unicode composition, no case folding), so comparing the result with the
 * allowlist stays an exact byte match and a lookalike spelling never matches an entry.
 */
export function readPushedBranchRef(bytes: Uint8Array): PushedBranchRef {
  let ref: string;
  try {
    ref = strictUtf8.decode(bytes);
  } catch {
    return { refused: "the ref name is not valid UTF-8" };
  }
  if (hasControlCharacter(ref) || c1Control.test(ref)) {
    return { refused: "the ref name contains a control character" };
  }
  const invisible = invisibleRefCharacter(ref);
  if (invisible !== undefined) {
    return {
      refused: `the ref name contains ${invisible}, an invisible or direction-changing character`,
    };
  }
  if (!ref.startsWith("refs/heads/")) {
    return { refused: "only branches under refs/heads/ can be pushed" };
  }
  return isWellFormedBranchRef(ref)
    ? { ref }
    : { refused: "the ref name is not a branch name Git accepts" };
}

/** The pushed destination ref read by {@link readPushedBranchRef}, or undefined if refused. */
export function decodePushedBranchRef(bytes: Uint8Array): string | undefined {
  const read = readPushedBranchRef(bytes);
  return "ref" in read ? read.ref : undefined;
}

/** True when `value` has no lone UTF-16 surrogate, so it has one exact UTF-8 spelling. */
function isWellFormedUnicode(value: string): boolean {
  return strictUtf8.decode(new TextEncoder().encode(value)) === value;
}

/** Canonical nonsecret native-push policy. Git refs remain case-sensitive. */
export function normalizePushRefAllowlist(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error("invalid-push-ref-allowlist");
  }
  const entries = value.map((entry: unknown) => {
    if (typeof entry !== "string") {
      throw new Error("invalid-push-ref-allowlist");
    }
    const ref = entry.endsWith("/*") ? entry.slice(0, -1) + "branch" : entry;
    // An entry with a lone surrogate or an invisible character could never match a
    // pushed ref; refuse it rather than leave a rule that silently matches nothing.
    if (
      !isWellFormedBranchRef(ref) ||
      !isWellFormedUnicode(ref) ||
      invisibleRefCharacter(ref) !== undefined
    ) {
      throw new Error("invalid-push-ref-allowlist");
    }
    return entry;
  });
  return Object.freeze([...new Set(entries)].sort());
}

export function allowsPushRef(allowlist: readonly string[], ref: string): boolean {
  return (
    ref.startsWith("refs/heads/") &&
    allowlist.some((entry) =>
      entry.endsWith("/*") ? ref.startsWith(entry.slice(0, -1)) : ref === entry,
    )
  );
}

/**
 * True when `name` is `repository` in any letter case. The registry delivers a lowercased
 * owner/repository, while GitHub answers with the repository's own spelling and its names
 * ignore case (findings 2232, 2236). Only ASCII names qualify, as on GitHub.
 */
export function isSameGitHubRepository(name: unknown, repository: string): boolean {
  return (
    typeof name === "string" &&
    /^[\w.-]+\/[\w.-]+$/.test(name) &&
    name.toLowerCase() === repository.toLowerCase()
  );
}

/**
 * True when `url` is GitHub's page for pull request `number` in `repository`. Only the
 * repository's letter case may differ; the host, path shape and number are exact.
 */
export function isGitHubPullUrl(url: unknown, repository: string, number: unknown): boolean {
  const prefix = "https://github.com/";
  const suffix = "/pull/" + String(number);
  return (
    typeof url === "string" &&
    Number.isSafeInteger(number) &&
    (number as number) > 0 &&
    url.startsWith(prefix) &&
    url.endsWith(suffix) &&
    isSameGitHubRepository(url.slice(prefix.length, -suffix.length), repository)
  );
}
