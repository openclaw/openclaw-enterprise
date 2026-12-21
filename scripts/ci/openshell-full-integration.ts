const policyLane = "openshell-policy";
const installerLane = "openshell-installers";
const privateLane = "openshell-private-model";
const privateLanes = [`${privateLane}-codex`, `${privateLane}-openclaw`];

// Preflight reads the selected release's manifest without executing its code.
export function fullIntegrationOpenShellLanes(lanes: Record<string, unknown>) {
  return [policyLane, installerLane, ...(privateLane in lanes ? privateLanes : [])];
}

const installerFiles = new Set([
  "tests/integration/openshell-upstream-real.test.ts",
  "tests/integration/local-first-agent-openshell-real.test.mjs",
  "tests/integration/dev-up-openshell-k3d-real.test.mjs",
  "tests/integration/local-first-agent-openshell-k3d-real.test.mjs",
]);

// Approved release ancestors can carry this 14-path layout from #5333 until #7224.
// The earlier 13-path set had two shard assignments, so leave its projection unchanged.
const legacyInstallerFiles = new Set([
  ...installerFiles,
  "tests/integration/openshell-git-finite-removal-real.test.ts",
]);
const legacyPaths = new Set([
  ...legacyInstallerFiles,
  "tests/integration/openshell-refresh-real.test.ts",
  "tests/integration/openshell-withdrawal-real.test.ts",
  "tests/integration/openshell-credentials-real.test.ts",
  "tests/integration/openshell-gateway-tool-policy-real.test.ts",
  "tests/integration/sandbox-driver-openshell-k3d-real.test.mjs",
  "tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts",
  "tests/integration/openshell-plugin-install-real.test.ts",
  "tests/integration/namespace-driver-openshell-k3d-real.test.ts",
  "tests/integration/openshell-git-retention-real.test.ts",
]);

export function isOpenShellInstallerFile(file: string | undefined) {
  return file !== undefined && installerFiles.has(file);
}

export function isOpenShellLane(lane: string) {
  return (
    lane === "openshell" ||
    lane === privateLane ||
    privateLanes.includes(lane) ||
    lane === policyLane ||
    lane === installerLane
  );
}

function hasFiles(lane: unknown): lane is { files: { path: string }[] } {
  return (
    typeof lane === "object" &&
    lane !== null &&
    "files" in lane &&
    Array.isArray(lane.files) &&
    lane.files.every(
      (file: unknown) =>
        typeof file === "object" &&
        file !== null &&
        "path" in file &&
        typeof file.path === "string",
    )
  );
}

export function projectFullIntegrationOpenShell(manifest: {
  lanes: Record<string, unknown>;
  groups?: unknown;
  runTags?: unknown;
}) {
  const { openshell: original, [privateLane]: privateModels, ...otherLanes } = manifest.lanes;
  const lanes = fullIntegrationOpenShellLanes(manifest.lanes);
  const groups = manifest.groups;
  if (
    !hasFiles(original) ||
    typeof groups !== "object" ||
    groups === null ||
    !("full" in groups) ||
    !Array.isArray(groups.full) ||
    groups.full.filter((lane: unknown) => lane === "openshell").length !== 1 ||
    lanes.some((lane) => lane in otherLanes) ||
    "openshell" in groups
  ) {
    throw new Error("Full Integration requires the canonical OpenShell lane exactly once.");
  }
  const paths = new Set(original.files.map(({ path }) => path));
  const installerPaths =
    paths.size === legacyPaths.size && [...paths].every((path) => legacyPaths.has(path))
      ? legacyInstallerFiles
      : installerFiles;
  const installers = original.files.filter(({ path }) => installerPaths.has(path));
  const shared = original.files.filter(({ path }) => !installerPaths.has(path));
  if (
    paths.size !== original.files.length ||
    installers.length !== installerPaths.size ||
    shared.length === 0
  ) {
    throw new Error("Full Integration requires two disjoint, nonempty OpenShell lanes.");
  }
  // Local runs can share a cluster. Hosted runs give each Harness its own runner.
  if (Object.hasOwn(manifest.lanes, privateLane)) {
    if (!hasFiles(privateModels) || privateModels.files.length !== privateLanes.length) {
      throw new Error("Full Integration requires exactly one file per private model job.");
    }
    const { files, ...settings } = privateModels;
    for (const name of privateLanes) {
      const selected = files.filter(
        ({ path }) => path === `tests/integration/${name}-real.test.ts`,
      );
      if (selected.length !== 1) {
        throw new Error(`Expected one private model test for ${name}.`);
      }
      otherLanes[name] = { ...settings, fileConcurrency: 1, parallelFiles: [], files: selected };
    }
  }
  // Each hosted job inherits the tags of the source files it runs.
  let runTags = manifest.runTags;
  if (runTags && typeof runTags === "object" && "openshell" in runTags) {
    const tags: Record<string, unknown> = { ...runTags };
    for (const name of lanes) {
      tags[name] = tags[privateLanes.includes(name) ? privateLane : "openshell"];
    }
    delete tags.openshell;
    delete tags[privateLane];
    runTags = tags;
  }
  return {
    ...manifest,
    ...(runTags !== undefined && { runTags }),
    lanes: {
      ...otherLanes,
      [policyLane]: { ...original, files: shared },
      [installerLane]: { ...original, files: installers },
    },
    groups: {
      ...groups,
      full: groups.full.flatMap((lane: unknown) => (lane === "openshell" ? lanes : [lane])),
      openshell: lanes,
    },
  };
}
