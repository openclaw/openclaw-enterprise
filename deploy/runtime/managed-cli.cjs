#!/usr/local/bin/node
// The node verifies this image manifest and executable before enrollment.
// The reviewed CLI release owns its single fixed credential environment name.
const release = require("../ai.openclaw.oce/release.json");
const env = Object.values(release.credentials)[0].delivery.env;
const binary = release.runtimeDirectory + "/bin/" + release.executable;
delete process.env[env];
try {
  const data = JSON.parse(process.env.OPENCLAW_WORKER_TOOL_DATA ?? "{}");
  delete process.env.OPENCLAW_WORKER_TOOL_DATA;
  const binding = JSON.parse(data.cliCredentialPlaceholders ?? "{}")[env];
  if (binding !== undefined) {
    const match =
      typeof binding.placeholder === "string" &&
      /^openshell:resolve:env:s[0-9a-f]{64}_([A-Z][A-Z0-9_]*)$/.exec(binding.placeholder);
    if (!match || match[1] !== binding.providerKey) {
      throw new Error();
    }
    process.env[env] = binding.placeholder;
  }
} catch {
  // A JSON parse error can include the supplied data.
  process.stderr.write("Invalid managed CLI credential placeholder.\n");
  process.exit(2);
}
process.execve(binary, [binary, ...process.argv.slice(2)], process.env);
