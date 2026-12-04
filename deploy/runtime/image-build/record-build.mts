import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [directory, openclawCommit, revision] = process.argv.slice(2);
if (!directory) {
  throw new Error("Missing runtime metadata directory");
}
const provenance: { commit?: unknown } = JSON.parse(
  readFileSync(join(directory, "provenance.json"), "utf8"),
);
const commit = /^[a-f0-9]{40}$/;
if (!openclawCommit || !commit.test(openclawCommit) || provenance.commit !== openclawCommit) {
  throw new Error("OpenClaw label must match packaged provenance");
}
if (revision && !commit.test(revision)) {
  throw new Error("Invalid OCE build revision");
}
writeFileSync(join(directory, "build.json"), JSON.stringify({ commit: revision || null }));
