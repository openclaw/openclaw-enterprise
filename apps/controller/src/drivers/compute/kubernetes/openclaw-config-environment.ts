import { isOpenClawBlockedEnvironmentVariable } from "@openclaw-enterprise/contracts";
import { environmentReferenceNames } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

// How OpenClaw applies a Configuration's own environment before it substitutes `${NAME}`
// references (`applyConfigEnvVars` in src/config/config-env-vars.ts, which takes its entries
// from `collectConfigRuntimeEnvVars` and `isConfigRuntimeEnvVarAllowed` in
// src/config/config-env-values.ts), at the commit below. The blocked lists live in
// packages/contracts/src/openclaw-host-env-policy.ts (copied whole from
// src/infra/host-env-security-policy.json): OpenClaw drops a Configuration variable they block, so
// a name this module took as set while OpenClaw drops it would pass admission and stop the Gateway
// at every start (finding 3059). When the commit in deploy/runtime/openclaw-source.json changes,
// compare those files and src/infra/env.ts and src/infra/host-env-security.ts between the two
// commits, update openclaw-host-env-policy.ts and this module, then the commit below; a
// conformance test fails until then.
export const OPENCLAW_CONFIG_ENVIRONMENT_COMMIT = "67f29364a94a82f93ca37e28f7e2d980ae05205a";

// `normalizeEnvVarKey(key, { portable: true })` in src/infra/host-env-security.ts.
const PORTABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// normalizeZaiEnv in src/infra/env.ts: a set Z_AI_API_KEY also sets ZAI_API_KEY.
const NORMALIZED_ALIASES: Readonly<Record<string, string>> = { Z_AI_API_KEY: "ZAI_API_KEY" };

function appliesConfigVariable(name: string, value: string): boolean {
  return (
    value.trim() !== "" &&
    !isOpenClawBlockedEnvironmentVariable(name) &&
    // containsEnvVarReference: OpenClaw never applies a value that holds a reference.
    environmentReferenceNames(value).length === 0
  );
}

/**
 * The variables OpenClaw sets from the Configuration's own `env`: each string under `env.vars`
 * and each other string key of `env` (not `shellEnv`), named as trimmed, that OpenClaw applies
 * (`appliesConfigVariable`). It sets them before it substitutes `${NAME}`, unless its environment
 * already has a value, which then sets the name anyway.
 */
export function openClawConfigEnvironmentNames(configuration: unknown): ReadonlySet<string> {
  const env = asRecord(asRecord(configuration)?.env);
  const names = new Set<string>();
  if (env === undefined) {
    return names;
  }
  for (const [rawName, value] of [
    ...Object.entries(asRecord(env.vars) ?? {}),
    ...Object.entries(env).filter(([key]) => key !== "shellEnv" && key !== "vars"),
  ]) {
    const name = rawName.trim();
    if (
      typeof value === "string" &&
      PORTABLE_NAME.test(name) &&
      appliesConfigVariable(name, value)
    ) {
      names.add(name);
    }
  }
  for (const [alias, name] of Object.entries(NORMALIZED_ALIASES)) {
    if (names.has(alias)) {
      names.add(name);
    }
  }
  return names;
}
