import type { V1Container, V1Volume, V1VolumeMount } from "@kubernetes/client-node";
import { canonicalPluginPackageContent, publishedPluginId } from "@openclaw-enterprise/contracts";

export const IMPORTED_PLUGIN_DIRECTORY = "/run/oce/imported-plugins";
const SOURCE_DIRECTORY = "/run/oce/imported-plugin-input";

export type ImportedPluginVerification =
  readonly (readonly [string, string])[] | { readonly skillsSha256: string };

export const IMPORTED_PLUGIN_INIT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const publishedId = ${publishedPluginId.toString()};
const canonical = ${canonicalPluginPackageContent.toString()};
const [source, target, expected] = process.argv.slice(1);
const pins = JSON.parse(expected);
const chunks = fs.readdirSync(source).filter((name) => /^chunk-[0-9]+$/.test(name))
  .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
const bytes = Buffer.concat(chunks.map((name, index) => {
  if (name !== "chunk-" + index) throw new Error("Missing imported plugin material.");
  return Buffer.from(fs.readFileSync(path.join(source, name), "utf8"), "base64");
}));
let releases;
if (pins.skillsSha256) {
  // The controller already checked the release pins before projecting the skill files.
  if (createHash("sha256").update(bytes).digest("hex") !== pins.skillsSha256) throw new Error("Imported skills failed digest verification.");
  releases = [{ skills: JSON.parse(bytes.toString("utf8")) }];
} else {
  releases = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(releases) || releases.length !== pins.length) throw new Error("Incomplete imported plugin material.");
  for (const [index, release] of releases.entries()) {
    const digest = createHash("sha256").update(canonical(release)).digest("hex");
    if (pins[index][0] !== publishedId(release) || pins[index][1] !== digest || release.digest !== digest) throw new Error("Imported plugin material failed digest verification.");
  }
}
// Restarting an init container reuses its private emptyDir. Only this init container can write it.
const skillsRoot = path.join(target, "skills");
fs.rmSync(skillsRoot, { recursive: true, force: true });
fs.mkdirSync(skillsRoot, { recursive: true });
const skillNames = new Set();
for (const release of releases) {
  for (const skill of release.skills) {
    if (!/^(?:oce-[0-9a-f]{24}:)?[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(skill.name) || skillNames.has(skill.name)) throw new Error("Invalid or duplicate imported skill name.");
    const directory = path.join(skillsRoot, skill.name);
    fs.mkdirSync(directory);
    for (const file of skill.files) {
      const parts = file.path.split("/");
      if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\"))) throw new Error("Invalid imported skill path.");
      const destination = path.join(directory, ...parts);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, Buffer.from(file.contentBase64, "base64"), { flag: "wx", mode: file.executable ? 0o555 : 0o444 });
    }
    if (!fs.statSync(path.join(directory, "SKILL.md")).isFile()) throw new Error("Missing imported SKILL.md.");
    skillNames.add(skill.name);
  }
}
fs.writeFileSync(path.join(target, "release.json"), JSON.stringify({ pins, hasSkills: skillNames.size > 0 }));
`;

export function importedPluginDeployment(
  pins: ImportedPluginVerification,
  source: V1Volume,
  image: string,
) {
  const volumes: V1Volume[] = [source, { name: "imported-plugin-material", emptyDir: {} }];
  const volumeMounts: V1VolumeMount[] = [
    { name: "imported-plugin-material", mountPath: IMPORTED_PLUGIN_DIRECTORY, readOnly: true },
  ];
  const initContainer: V1Container = {
    name: "prepare-imported-plugins",
    image,
    imagePullPolicy: "IfNotPresent",
    command: ["node", "-e", IMPORTED_PLUGIN_INIT],
    args: [SOURCE_DIRECTORY, IMPORTED_PLUGIN_DIRECTORY, JSON.stringify(pins)],
    volumeMounts: [
      { name: source.name, mountPath: SOURCE_DIRECTORY, readOnly: true },
      { name: "imported-plugin-material", mountPath: IMPORTED_PLUGIN_DIRECTORY },
    ],
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    },
  };
  return { volumes, volumeMounts, initContainers: [initContainer] };
}
