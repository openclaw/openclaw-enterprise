import { isDeepStrictEqual } from "node:util";
import {
  ConfigurationValidationError,
  validatePublicOnlyAdditions,
  validateSandboxNetworkGrants,
  validateSandboxDeploymentNetworkGrants,
  type SandboxDriver,
  type SandboxNetworkGrant,
  type SandboxNetworkPolicyScope,
  type SandboxPolicySnapshot,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { ResourceStateConflictError, SandboxNetworkPolicyConflictError } from "./errors.ts";

type SandboxPolicyAdmissionDriver = Pick<
  SandboxDriver,
  "id" | "implementation" | "admitNetworkPolicy"
>;

const sandboxPolicyRefused = () =>
  new ResourceStateConflictError(
    "The Sandbox Driver cannot enforce the complete requested policy.",
    [
      {
        path: "",
        code: "INVALID_VALUE",
        message: "The selected Driver could not validate the configuration.",
      },
    ],
  );

export function defaultDeploymentSandboxPolicy(
  sandbox: SandboxPolicyAdmissionDriver | undefined,
  version: number,
  scope: SandboxNetworkPolicyScope,
): SandboxPolicySnapshot | undefined {
  if (sandbox?.admitNetworkPolicy === undefined) {
    if (scope.deploymentGrants?.length) {
      throw sandboxPolicyRefused();
    }
    return undefined;
  }
  return checkedSandboxPolicySnapshot(sandbox, [], version, undefined, scope);
}

export function checkedSandboxPolicySnapshot(
  driver: SandboxPolicyAdmissionDriver,
  additions: readonly SandboxNetworkGrant[],
  version: number,
  defaults?: SandboxPolicySnapshot["defaults"],
  scope?: SandboxNetworkPolicyScope,
): SandboxPolicySnapshot {
  let returned: SandboxPolicySnapshot;
  try {
    validatePublicOnlyAdditions({ additions, publicOnlyAdditions: scope?.publicOnlyAdditions });
    validateSandboxDeploymentNetworkGrants(scope?.deploymentGrants ?? []);
    returned = driver.admitNetworkPolicy!(
      immutableCopy(additions),
      version,
      defaults,
      scope && immutableCopy(scope),
    );
  } catch (error) {
    // Preserve structured producer diagnostics; unknown exceptions (including null)
    // fail immediately, without retrying or inspecting their contents.
    throw error instanceof ConfigurationValidationError ||
      error instanceof SandboxNetworkPolicyConflictError
      ? error
      : sandboxPolicyRefused();
  }
  try {
    // Only OCC can attach repository policy. Cloning could discard a non-enumerable key.
    if (Object.hasOwn(returned, "repositoryNetworkPolicy")) {
      throw sandboxPolicyRefused();
    }
    // Detach once before inspecting values: a Driver may return mutable data or accessors.
    // OCC owns the exact ordered grants; the Driver still owns opaque defaults.
    const snapshot = immutableCopy(returned);
    validateSandboxNetworkGrants(snapshot?.additions);
    validateSandboxDeploymentNetworkGrants(snapshot?.deploymentGrants ?? []);
    if (
      snapshot.driverId !== driver.id ||
      snapshot.implementation !== driver.implementation ||
      snapshot.version !== version ||
      snapshot.defaults === null ||
      typeof snapshot.defaults !== "object" ||
      Array.isArray(snapshot.defaults) ||
      !isDeepStrictEqual(snapshot.additions, additions) ||
      !isDeepStrictEqual(snapshot.publicOnlyAdditions, scope?.publicOnlyAdditions) ||
      !isDeepStrictEqual(snapshot.deploymentGrants ?? [], scope?.deploymentGrants ?? [])
    ) {
      throw sandboxPolicyRefused();
    }
    return snapshot;
  } catch {
    // Never include unknown Driver-returned values or exceptions in diagnostics.
    throw sandboxPolicyRefused();
  }
}
