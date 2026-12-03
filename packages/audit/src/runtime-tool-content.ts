import { redactAuditText } from "./runtime-reference.ts";

const maxArgumentBytes = 4096;

export function normalizeRuntimeToolName<Name>(source: string, name: Name): Name | "exec" {
  return source === "codex" && (name === "bash" || name === "exec_command") ? "exec" : name;
}

function hasMixedCaseAndDigit(value: string) {
  return /[A-Z]/u.test(value) && /[a-z]/u.test(value) && /[0-9]/u.test(value);
}

// A secret value can have no known prefix. Withhold:
// - a run of 20+ key or base64 characters mixing upper case, lower case, and digits
// - a 32–64 character hex key mixing hex letters and digits
// - a non-path base64 token (>= 36 chars, <= 2 slashes, not starting with / or ./)
//   mixing upper case, lower case, and digits (e.g., 40-char AWS secret access keys)
function opaqueCredentialRun(text: string) {
  for (const [run] of text.matchAll(/[A-Za-z0-9+_-]{20,}/gu)) {
    if (
      hasMixedCaseAndDigit(run) ||
      (/^[0-9a-fA-F]{32,64}$/u.test(run) && /[a-fA-F]/u.test(run) && /[0-9]/u.test(run))
    ) {
      return true;
    }
  }
  for (const [rawToken] of text.matchAll(/[^\s"'`()[\]{}<>,;]+/gu)) {
    const token = rawToken.replace(/[.!?]+$/u, "");
    if (
      token.length >= 36 &&
      token.includes("/") &&
      !token.startsWith("/") &&
      !token.startsWith("./") &&
      !token.startsWith("../") &&
      !token.endsWith("/") &&
      /^[A-Za-z0-9+/_-]+$/u.test(token) &&
      (token.match(/\//gu)?.length ?? 0) <= 2 &&
      hasMixedCaseAndDigit(token)
    ) {
      return true;
    }
  }
  return false;
}

function sensitiveToolText(text: string) {
  return (
    redactAuditText(text) !== text ||
    opaqueCredentialRun(text) ||
    // A reviewer can quote the value it refuses next to a plain credential word.
    /\b(?:passwords?|passwd|secrets?|tokens?|api[-_ ]?keys?|access[-_ ]?keys?|private[-_ ]?keys?)\b/iu.test(
      text,
    ) ||
    // NFKC covers full-width delimiters. Also reject colon lookalikes,
    // structured values, and escaped or encoded delimiters.
    /[:=∶꞉ː{}]|\[\s*["']|\\(?:["']|u[0-9a-f]{4}|x[0-9a-f]{2})|%(?:22|27|3a|3d|5c|7b|7d)/iu.test(
      text,
    ) ||
    // A tool can give a credential flag any name, or attach a value to a
    // short option (-pVALUE). Only retain the common help and version flags.
    /(?:^|[^\w./\u2010-\u2015\u2212-])[\u2010-\u2015\u2212-](?!-(?:help|version)(?=$|[\s"',!?)]|\.(?:$|\s)))[\u2010-\u2015\u2212-]*[a-z]/iu.test(
      text,
    ) ||
    /(?:[a-z][a-z0-9+.-]*:\/\/|\bbearer(?:\s+|\s*[:=])|\bbasic\s+[a-z0-9+/=_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu.test(
      text,
    )
  );
}

// Only these individual fields may leave chat history. Omit credentials,
// URLs, environment assignments, script bodies, and unrelated tool arguments.
export function permittedRuntimeToolText(value: unknown) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxArgumentBytes) {
    return undefined;
  }

  // Keep only the literal status prefix. Check both forms so a full-width
  // flag, header, token, or secret label cannot evade the same exclusions.
  const text = value.replace(/^Denied: /u, "");
  const normalized = text.normalize("NFKC");
  if (sensitiveToolText(text) || (normalized !== text && sensitiveToolText(normalized))) {
    return undefined;
  }
  return value;
}

// A path or a command is not prose. Withhold one that has a credential word
// anywhere, also inside a name such as api_token.txt or apiToken.json.
function permittedRuntimeToolArgument(value: unknown) {
  const text = permittedRuntimeToolText(value);
  return text &&
    !/passw|secret|token|credential|(?:api|access|private)[-_]?key/iu.test(text.normalize("NFKC"))
    ? text
    : undefined;
}

export function runtimeToolArgumentSummary(name: string, args: Record<string, unknown>) {
  if (
    ["read", "write", "edit", "delete", "read_file", "write_file", "delete_file"].includes(name)
  ) {
    const path = permittedRuntimeToolArgument(args.path ?? args.file_path ?? args.filePath);
    return path ? { path } : undefined;
  }
  if (name !== "exec") {
    return undefined;
  }
  const raw = args.command ?? args.cmd;
  if (typeof raw !== "string" || Buffer.byteLength(raw) > maxArgumentBytes) {
    return undefined;
  }
  // Codex runs every command as `/usr/bin/bash -c '<command>'`. The shell runs
  // the quoted text unchanged, so check that text and show the full command.
  const quoted = /^(?:(?:\/usr)?\/bin\/)?(?:bash|sh) -l?c '([^']*)'$/u.exec(raw)?.[1];
  const command = permittedRuntimeToolArgument(quoted ?? raw);
  // Arbitrary shell strings can embed credentials, tokens and full request bodies.
  // Show simple file operations only. Never expose a shell script or its environment.
  if (
    !command ||
    !/^(?:cat|ls|head|tail|stat|wc|pwd|rm|touch|mkdir|rmdir|cp|mv)(?: [a-zA-Z0-9._/@+-]+)*$/u.test(
      command,
    )
  ) {
    return undefined;
  }
  const cwd = permittedRuntimeToolArgument(args.cwd ?? args.workdir);
  return { command: quoted === undefined ? command : raw, ...(cwd ? { cwd } : {}) };
}
