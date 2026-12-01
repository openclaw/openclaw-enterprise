import { redactAuditText } from "./runtime-reference.ts";

function containsStructuredContent(value: string) {
  // Suppress structured values, even when a tool escapes the quotes or
  // uses an arbitrary key name. Never attempt to extract a safe subset.
  const text = value.normalize("NFKC");
  if (
    // A variable can carry credentials under any name. Compare the
    // normalized form so full-width punctuation cannot hide an assignment.
    /\b[a-z_][a-z0-9_]*["']?\s*\+?=/iu.test(text) ||
    /[{}]|\[\s*["']|["']\s*[:=]|\\(?:["']|u[0-9a-f]{4}|x[0-9a-f]{2})|%(?:22|27|3a|3d|5c|7b|7d)/iu.test(
      text,
    )
  ) {
    return true;
  }

  // A label such as clientSecret or X-Access-Token can have a prefix
  // or separators. Check only text before a colon so ordinary prose can
  // still mention a credential name without exposing its value.
  const labels = text.split(":");
  labels.pop();
  return labels.some((label) => {
    const lastWord = label.trimEnd().split(/\s+/u).at(-1) ?? "";
    // Treat a field-shaped label as structured data even when its name
    // is specific to one tool and has no familiar credential prefix.
    if (/[a-z][A-Z]|[a-zA-Z0-9][_.-][a-zA-Z0-9]|^[A-Z]{3,}$/u.test(lastWord)) {
      return true;
    }
    return /authorization|auth$|cookie|password|passwd|token|secret|apikey|accesskey|privatekey|credential/u.test(
      label.toLowerCase().replace(/[^a-z0-9]/gu, ""),
    );
  });
}

// Only these individual fields may leave chat history. Omit credentials,
// URLs, environment assignments, script bodies, and unrelated tool arguments.
export function permittedRuntimeToolText(value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    Buffer.byteLength(value) > 4096 ||
    redactAuditText(value) !== value ||
    // A tool can give a credential flag any name, or attach a value to a
    // short option (-pVALUE). Only retain the common help and version flags.
    /(?:^|[^\w./-])-(?!-(?:help|version)(?=$|[\s"',!?)]|\.(?:$|\s)))-?[a-z]/iu.test(value) ||
    containsStructuredContent(value) ||
    /(?:[a-z][a-z0-9+.-]*:\/\/|\bbearer(?:\s+|\s*[:=])|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu.test(
      value,
    )
  ) {
    return undefined;
  }
  return value;
}

export function runtimeToolArgumentSummary(name: string, args: Record<string, unknown>) {
  if (
    ["read", "write", "edit", "delete", "read_file", "write_file", "delete_file"].includes(name)
  ) {
    const path = permittedRuntimeToolText(args.path ?? args.file_path ?? args.filePath);
    return path ? { path } : undefined;
  }
  if (name !== "exec") {
    return undefined;
  }
  const command = permittedRuntimeToolText(args.command ?? args.cmd);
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
  const cwd = permittedRuntimeToolText(args.cwd ?? args.workdir);
  return { command, ...(cwd ? { cwd } : {}) };
}
