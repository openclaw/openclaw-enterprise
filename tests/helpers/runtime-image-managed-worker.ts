// Match the installed-worker probe's read-only image and writable temporary state.
// The production bootstrap authenticates this one provenance file before MCP setup.
export const managedWorkerNodePermissions = [
  "--permission",
  "--allow-fs-read=/usr",
  "--allow-fs-read=/app",
  "--allow-fs-read=/tmp",
  "--allow-fs-read=/opt/oce/runtime/provenance.json",
  "--allow-fs-write=/tmp",
  "--allow-child-process",
] as const;
