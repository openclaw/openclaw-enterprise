import { sha256Hex } from "@openclaw-enterprise/utils";
import {
  MAX_EXEC_STDIN_BYTES,
  type OpenShellGatewayClient,
} from "../../../backends/openshell/gateway-client.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";

// Provider files are bounded individually and in aggregate. Keep the controls and
// digest there and transfer the base64 archive through private exec for every size.
export function projectPluginArchive(manifest: Record<string, unknown>) {
  const { nativePluginArchive: archive, ...control } = manifest;
  if (archive === undefined) {
    return undefined;
  }
  const digest = control.nativePluginArchiveSha256;
  if (typeof archive !== "string" || !archive.length || sha256Hex(archive) !== digest) {
    throw new OpenShellSandboxConfigurationFailure("OpenShell requires a verified plugin archive.");
  }
  const count = Math.ceil(archive.length / MAX_EXEC_STDIN_BYTES);
  return { archive, digest, count, manifest: JSON.stringify({ ...control, archiveParts: count }) };
}

export type PluginArchive = NonNullable<ReturnType<typeof projectPluginArchive>>;

const STAGE_CHUNK = String.raw`
const fs = require("node:fs");
const crypto = require("node:crypto");
const [digest, part, count] = process.argv.slice(1);
const base = require("node:path").join(process.env.HOME, ".oce-plugins-" + digest);
function verified() {
  const hash = crypto.createHash("sha256");
  for (let i = 0; i < Number(count); i++) {
    const path = base + "-" + i;
    if (!fs.existsSync(path)) return false;
    hash.update(fs.readFileSync(path));
  }
  return hash.digest("hex") === digest;
}
if (part === "check") process.exit(verified() ? 0 : 1);
const target = base + "-" + part;
const file = target + "-" + crypto.randomUUID();
fs.mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
fs.writeFileSync(file, fs.readFileSync(0), { flag: "wx", mode: 0o400 });
fs.renameSync(file, target);
if (Number(part) + 1 === Number(count) && !verified()) process.exit(1);
`;

export async function stagePluginArchive(
  client: OpenShellGatewayClient,
  workspace: string,
  sandbox: string,
  home: string,
  { archive, digest, count }: PluginArchive,
  signal: AbortSignal,
) {
  const exec = (part: string, stdin: string) =>
    client.execSandbox(
      {
        workspace,
        sandbox,
        command: ["/usr/local/bin/node", "-e", STAGE_CHUNK, digest, part, String(count)],
        environment: { HOME: home },
        stdin,
        timeoutSeconds: 30,
      },
      signal,
    );
  // Reconciliation also visits already-running Sandboxes. Do not upload their files again.
  if ((await exec("check", "")) === 0) {
    return;
  }
  for (let i = 0; i < count; i++) {
    const offset = i * MAX_EXEC_STDIN_BYTES;
    const code = await exec(String(i), archive.slice(offset, offset + MAX_EXEC_STDIN_BYTES));
    if (code !== 0) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell could not stage the plugin archive.",
      );
    }
  }
}

// The supervisor can become ready before private exec is available. Hydrate the
// launcher's own manifest only after every chunk matches the admitted digest.
// A process restart can reuse the private files. A replacement Pod gets a fresh delivery.
export const PLUGIN_ARCHIVE_WAIT = String.raw`{
  const fs = require("node:fs");
  const path = require("node:path");
  const manifest = JSON.parse(fs.readFileSync(process.env.OPENCLAW_PLUGIN_RUNTIME_MANIFEST, "utf8"));
  const digest = manifest.nativePluginArchiveSha256;
  const base = path.join(process.env.HOME, ".oce-plugins-" + digest);
  const deadline = Date.now() + 300000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const parts = [];
  for (let i = 0; i < manifest.archiveParts; i++) {
    const file = base + "-" + i;
    while (!fs.existsSync(file)) {
      if (Date.now() >= deadline) throw new Error("Plugin archive delivery timed out.");
      Atomics.wait(sleeper, 0, 0, 100);
    }
    parts.push(fs.readFileSync(file, "utf8"));
  }
  const archive = parts.join("");
  if (require("node:crypto").createHash("sha256").update(archive).digest("hex") !== digest) {
    throw new Error("Plugin archive does not match its admitted digest.");
  }
  delete manifest.archiveParts;
  manifest.nativePluginArchive = archive;
  const target = base + ".json";
  const temporary = target + "-" + require("node:crypto").randomUUID();
  fs.writeFileSync(temporary, JSON.stringify(manifest), { flag: "wx", mode: 0o400 });
  fs.renameSync(temporary, target);
  process.env.OPENCLAW_PLUGIN_RUNTIME_MANIFEST = target;
}
`;
