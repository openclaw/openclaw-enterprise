#!/usr/local/bin/node --jitless
import { readFileSync } from "node:fs";

if (process.argv[2] !== "get") {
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

const password = process.env.OCE_GITHUB_GIT_AUTH;
if (attrs.protocol === "https" && attrs.host === "github.com" && password) {
  process.stdout.write(
    `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${password}\n\n`,
  );
}
