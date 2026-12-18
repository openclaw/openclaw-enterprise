// Select the documented CLI path for a new installation. Require one block per
// step so an edited or duplicated instruction cannot silently skip coverage.
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
const mode = process.argv[3];
if (root === undefined) {
  throw new TypeError("Output directory argument is required");
}
if (mode !== undefined && mode !== "bootstrap") {
  throw new TypeError("Unknown quickstart setup mode");
}

function step(file: string, command: string): string {
  return execFileSync(
    process.execPath,
    ["scripts/ci/k3d-quickstart/guide-bash.ts", file, command],
    {
      encoding: "utf8",
    },
  );
}

const local = "docs/guides/deploy/local-setup.md";
const agent = "docs/guides/deploy/deploy-first-agent.md";

// We supply a PAT to the guide's API-key example. Review the whole extracted
// block if it changes, including how it reads the secret and checks readiness.
function codexPatSource(): string {
  const block = step(agent, 'request POST "$base/credential-sources"');
  const reviewed = "03708530d88ac9841de7f9fefe619a05c5f42c13f1b72783fa8034e74e3425d8";
  if (hash("sha256", block) !== reviewed) {
    throw new Error(
      `Review the changed static Source example in ${agent} before using the CI PAT.`,
    );
  }
  return block
    .replace(
      "credential_file=/secure/oce/openai-api-key",
      'credential_file="${CODEX_TOKEN_FILE:?}"',
    )
    .replace('provider_preset:"openai"', 'provider_preset:"codex-pat"');
}

const before = [
  step(local, './bin/occ dev up --sandbox-network-policy-file "$RUN_DIR/artifacts.yaml"'),
  step(local, 'node "$RUN_DIR/configure-installation.mts"'),
  step(local, "PLATFORM=local-k3d"),
];
const outputs: [string, string[]][] = [["setup-before-browser.sh", before]];
if (mode !== "bootstrap") {
  before.push(
    step(agent, 'resource_prefix="$name-$(date +%s)"'),
    codexPatSource(),
    step(agent, 'agent=$(jq -er .data.id "$RUN_DIR/agent")'),
    step(agent, 'cfg=$(jq -er .data.id "$RUN_DIR/configuration")'),
    step(agent, "# Provision transport once, before the first revision."),
    // Failure recovery must know the new Agent even if its first deployment fails.
    "save_session",
    step(agent, "deploy_and_wait"),
  );
  outputs.push(["setup-after-browser.sh", [step(agent, "save_session")]]);
}
for (const [file, blocks] of outputs) {
  writeFileSync(join(root, file), blocks.join("\n"), { mode: 0o600, flag: "wx" });
}
