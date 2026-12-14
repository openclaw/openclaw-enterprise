// Advisory eligibility runs before dependency setup.
import { readFileSync } from "node:fs";

// A whole OpenShell lane includes installers. They must keep their native
// inputs and source-build proofs even when another shard uses the archive.
export function usesPreparedOpenShellRuntime(file, prepare) {
  return (
    Boolean(file) &&
    !prepare.selfProvisionedFiles.includes(file) &&
    !prepare.sourceBuildFiles.includes(file)
  );
}

export function advisoryRuntimeConsumers(invocations) {
  const { prepare } = JSON.parse(readFileSync("scripts/ci/test-suites/openshell.json", "utf8"));
  const consumers = invocations.filter(
    ({ lane, file, podman }) =>
      !podman &&
      (lane === "gateway-routing" ||
        (lane === "openshell" && usesPreparedOpenShellRuntime(file, prepare))),
  );
  // A single consumer gains nothing from a producer VM and an archive transfer.
  return consumers.length >= 2 ? consumers : [];
}
