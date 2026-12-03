import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type JiraRelease = {
  version: string;
  sourceCommit: string;
  executable: string;
  skill: string;
  skillSha256: string;
  configFile: string;
  configSha256: string;
  artifacts: Record<string, { url: string; archiveSha256: string; binarySha256: string }>;
};

const [releaseDirectory, platform, binDirectory, downloadPinned] = process.argv.slice(2);
if (!releaseDirectory || !platform || !binDirectory || !downloadPinned) {
  throw new Error("Expected release directory, platform, bin directory and pinned downloader.");
}
const release: JiraRelease = JSON.parse(readFileSync(join(releaseDirectory, "release.json"), "utf8"));
const artifact = release.artifacts[platform];
if (!artifact || release.executable !== "jira" || release.configFile !== "config.yml") {
  throw new Error(`Invalid managed Jira release for ${platform}.`);
}

function verify(path: string, digest: string): void {
  if (createHash("sha256").update(readFileSync(path)).digest("hex") !== digest) {
    throw new Error(`Managed Jira artifact digest mismatch for ${path}.`);
  }
}

const stage = mkdtempSync(join(tmpdir(), "oce-jira-"));
try {
  verify(join(releaseDirectory, "skills", release.skill, "SKILL.md"), release.skillSha256);
  verify(join(releaseDirectory, release.configFile), release.configSha256);
  const archive = join(stage, "jira.tar.gz");
  execFileSync("bash", [downloadPinned, artifact.url, archive, artifact.archiveSha256], {
    stdio: "inherit",
  });
  const archiveRoot = platform === "linux-amd64" ? "jira_1.7.0_linux_x86_64" : "jira_1.7.0_linux_arm64";
  if (platform !== "linux-amd64" && platform !== "linux-arm64") {
    throw new Error(`Unsupported managed Jira platform: ${platform}.`);
  }
  execFileSync("tar", ["-xzf", archive, "--strip-components=2", "-C", stage, `${archiveRoot}/bin/jira`]);
  const binary = join(stage, "jira");
  verify(binary, artifact.binarySha256);
  const version = execFileSync(binary, ["version"], { encoding: "utf8" });
  if (!version.includes(`Version="${release.version}"`) || !version.includes(`GitCommit="${release.sourceCommit}"`)) {
    throw new Error(`Managed Jira CLI version mismatch for ${platform}.`);
  }
  chmodSync(binary, 0o755);
  copyFileSync(binary, join(binDirectory, release.executable));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
