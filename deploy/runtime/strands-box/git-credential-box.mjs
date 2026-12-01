#!/usr/local/bin/node --jitless
import { readFileSync } from "node:fs";

const arg = process.argv[2] ?? "";
const password = process.env.OCE_GITHUB_GIT_AUTH;
const validPhantom = typeof password === "string" && password.startsWith("strands_box_");

// Primary path: GIT_ASKPASS (direct execve from git without /bin/sh).
if (/^Username for 'https:\/\/github\.com(?:\/[^']*)?':\s*$/u.test(arg)) {
  if (validPhantom) {
    process.stdout.write("x-access-token\n");
  }
  process.exit(0);
}
if (/^Password for 'https:\/\/x-access-token@github\.com(?:\/[^']*)?':\s*$/u.test(arg)) {
  if (validPhantom) {
    process.stdout.write(`${password}\n`);
  }
  process.exit(0);
}

// Secondary compatibility path: git credential helper `get`.
if (arg !== "get") {
  process.exit(0);
}

const input = readFileSync(0, "utf8");
const attrs = Object.create(null);
for (const line of input.split(/\r?\n/u)) {
  const sep = line.indexOf("=");
  if (sep > 0) {
    attrs[line.slice(0, sep)] = line.slice(sep + 1);
  }
}

if (attrs.protocol === "https" && attrs.host === "github.com" && validPhantom) {
  process.stdout.write(
    `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${password}\n\n`,
  );
}
