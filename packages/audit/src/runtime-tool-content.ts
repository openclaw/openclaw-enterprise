import { redactAuditText } from "./runtime-reference.ts";

// Only these individual fields may leave chat history. Omit credentials,
// URLs, environment assignments, script bodies, and unrelated tool arguments.
export function permittedRuntimeToolText(value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    Buffer.byteLength(value) > 4096 ||
    redactAuditText(value) !== value ||
    // A variable can carry credentials under any name. Reject assignments even
    // when the text quotes the key, appends a value, or adds spaces around "=".
    /\b[a-z_][a-z0-9_]*["']?\s*\+?=/iu.test(value) ||
    // A tool can give a credential flag any name, or attach a value to a
    // short option (-pVALUE). Only retain the common help and version flags.
    /(?:^|[^\w./-])-(?!-(?:help|version)(?=$|[\s"',!?)]|\.(?:$|\s)))-?[a-z]/iu.test(value) ||
    /(?:\b|_)(?:authorization|cookie|password|passwd|token|secret|(?:api|access|private)[_-]?key)["']?\s*:/iu.test(
      value,
    ) ||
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
