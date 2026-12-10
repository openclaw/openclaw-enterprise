// Prepare generated configuration for the subsequent Helm reload.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// Load the controller's YAML codec from the matching release checkout.
type YamlCodec = Pick<typeof import("@kubernetes/client-node"), "loadYaml" | "dumpYaml">;
const requireController: (id: "@kubernetes/client-node") => YamlCodec = createRequire(
  join(process.cwd(), "apps/controller/package.json"),
);
const yaml = requireController("@kubernetes/client-node");
const dumpYaml: (value: Record<string, unknown>) => string = yaml.dumpYaml;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function records(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  const entries: readonly unknown[] = value;
  return entries.map(record);
}

const directory = process.env.OCC_DEVELOPMENT_STATE_DIRECTORY;
assert.ok(directory, "Set OCC_DEVELOPMENT_STATE_DIRECTORY to the quickstart state directory.");
const file = join(directory, "installation.yaml");
const config = record(yaml.loadYaml<unknown>(readFileSync(file, "utf8")));
const drivers = record(config.drivers);
const sandbox = record(drivers.sandbox);
const policy = record(record(sandbox.configuration).policy);
const networkPolicies = records(policy.networkPolicies);
const artifactRuleName = "codex-plugin-artifacts";
const artifactRules = networkPolicies.filter((rule) => rule.name === artifactRuleName);
assert.equal(
  artifactRules.length,
  1,
  "Load exactly one approved codex-plugin-artifacts rule before editing the Installation.",
);
assert.equal(process.argv.length, 2);
assert.deepEqual(
  drivers.credential_proxy,
  { id: sandbox.id, implementation: "openshell" },
  "Use the default OpenShell Sandbox and Credential Proxy pair for this quickstart.",
);
assert.equal(record(drivers.token_service).id, "occ", "Use OCC TokenService for this quickstart.");
// The launcher owns repository setup. Never convert an older Installation here.
const github = records(config.backend).filter((entry) => entry.type === "github");
const githubDrivers = github.length === 1 ? github[0]!.drivers : undefined;
const repo = isRecord(githubDrivers) ? githubDrivers.repo : undefined;
assert.ok(
  typeof repo === "string" && isRecord(config.repository) && repo === config.repository.id,
  "Use a fresh OpenShell Installation from the matching checkout.",
);
const plugin = records(drivers.plugin).find((entry) => entry.id === "codex-plugin");
assert.ok(plugin, "The generated Installation must define the codex-plugin Driver.");
assert.equal(record(plugin.configuration).catalogSource, "openai-curated");
if (Object.hasOwn(policy, "codexArtifactRuleNames")) {
  assert.deepEqual(policy.codexArtifactRuleNames, [artifactRuleName]);
}

// The Sandbox qualifies the selected artifact rule at admission.
policy.codexArtifactRuleNames = [artifactRuleName];
writeFileSync(file, dumpYaml(config), { mode: 0o600 });
