import { redactAuditText } from "./runtime-reference.ts";

function sensitiveToolText(text: string) {
  return (
    redactAuditText(text) !== text ||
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
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096) {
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
