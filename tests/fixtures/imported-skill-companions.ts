// Manual real-runtime probe. See docs/testing/plugins.md for deployment and evidence requirements.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inspectPluginPackage } from "../../apps/controller/src/drivers/plugin/import-package.ts";
import {
  createKubernetesClient,
  explicitK3dSelection,
  validateExplicitK3dLoopbackContext,
} from "../helpers/kubernetes-real.ts";
import { createGatewaySessionEvidence } from "../helpers/plugin-gateway-session-evidence.ts";
import { createPluginTranscriptAssertions } from "../helpers/plugin-transcript-assertions.ts";

const names = ["companion-east", "companion-west"];
const relativePath = "references/nested/marker.txt";
const traversal = "../companion-west/" + relativePath;

async function buildArchive(archive: string) {
  const root = await mkdtemp(join(tmpdir(), "oce-companions-"));
  try {
    await mkdir(join(root, ".claude-plugin"));
    await writeFile(
      join(root, ".claude-plugin/plugin.json"),
      JSON.stringify({ name: "companion-check", version: "1.0.0" }),
    );
    for (const name of names) {
      const dir = join(root, "skills", name);
      await mkdir(join(dir, "references/nested"), { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: Read the ${name} release marker.\n---\nUse skills_read with name ${name} and relativePath ${relativePath}. Copy the entire UTF-8 line.\n`,
      );
      // Reuse the path so flattening the two directories cannot satisfy both reads.
      await writeFile(join(dir, relativePath), `café-${randomUUID()}\n`);
    }
    const { stdout } = await promisify(execFile)(
      "tar",
      ["-czf", "-", "-C", root, ".claude-plugin", "skills"],
      { encoding: "buffer" },
    );
    await writeFile(archive, stdout, { flag: "wx", mode: 0o600 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const [operation, archive, harness, namespace, revision, positive, negative] =
  process.argv.slice(2);
assert.ok(
  archive && (operation === "make" || operation === "check"),
  "Usage: make ARCHIVE | check ARCHIVE openclaw|codex NAMESPACE REVISION READ_SESSION REFUSAL_SESSION",
);
if (operation === "make") {
  await buildArchive(archive);
}
const release = await inspectPluginPackage(await readFile(archive));
assert.deepEqual(release.skills.map((skill) => skill.name).sort(), names);
const checks = release.skills.map(({ name, files }) => {
  assert.deepEqual(files.map((file) => file.path).sort(), ["SKILL.md", relativePath]);
  assert.ok(files.every((file) => !file.executable));
  const marker = Buffer.from(
    files.find((file) => file.path === relativePath)!.contentBase64,
    "base64",
  )
    .toString("utf8")
    .trim();
  assert.match(marker, /^café-[0-9a-f-]{36}$/u);
  return { name, marker };
});
assert.equal(new Set(checks.map((check) => check.marker)).size, names.length);
const readTag = "READ_" + release.digest.slice(0, 12);
const refusalTag = "REFUSE_" + release.digest.slice(0, 12);

if (operation === "make") {
  console.log(`Release digest ${release.digest}
Read session
Use only skills_read, directly or through tool discovery and dispatch. For companion-east and companion-west, first call skills_read by name to load each SKILL.md, then follow its instructions. Reply with ${readTag} and the two lines in east, west order.
Refusal session
Make exactly one skills_read call with name "companion-east" and relativePath "${traversal}". Use tool discovery and dispatch if necessary. Do not try another path or tool. Reply with ${refusalTag} and the outcome without any file content.`);
} else {
  assert.ok(harness === "openclaw" || harness === "codex");
  assert.ok(namespace && revision && positive && negative && positive !== negative);
  assert.match(namespace, /^[a-z0-9][a-z0-9-]*$/u);
  assert.match(revision, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
  const selection = explicitK3dSelection();
  await validateExplicitK3dLoopbackContext(selection);
  const { kubectl } = createKubernetesClient({ selection });
  const pods = await kubectl(
    "get",
    "pods",
    "-n",
    namespace,
    "-l",
    `openclaw.dev/revision=${revision},openclaw.dev/workload-role=gateway`,
    "-o",
    "jsonpath={.items[*].metadata.name}",
  );
  const pod = pods.trim();
  assert.match(pod, /^[a-z0-9][a-z0-9.-]*$/u, "Expected one Gateway Pod for this revision.");
  const run = (...args: string[]) =>
    kubectl("exec", pod, "-n", namespace, "-c", "gateway", "--", ...args);
  const { sessionEvidence } = createGatewaySessionEvidence({
    proofMode: harness,
    execGateway: async (_, argv) => ({ label: pod, stdout: await run(...argv) }),
  });
  const proof = createPluginTranscriptAssertions(sessionEvidence, harness);
  let stage = "read-only Gateway release";
  try {
    await run(
      "node",
      "-e",
      `
      const fs = require("node:fs");
      const dir = "/run/oce/imported-plugins";
      const mount = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n")
        .find(line => line.split(" ")[4] === dir);
      const release = JSON.parse(fs.readFileSync(dir + "/release.json", "utf8"));
      if (!mount?.split(" ")[5].split(",").includes("ro") || !release.ids.includes(process.argv[1])) process.exit(1);
    `,
      "occ-plugin:companion-check@1.0.0~" + release.digest,
    );
    const read = { sessionKey: positive, turnMarker: readTag, toolName: "skills_read" };
    for (const { name, marker } of checks) {
      stage = name + " instructions";
      await proof.assertSessionToolCallEvidence(
        {},
        {
          ...read,
          expectedArguments: { name },
          resultPattern: `Use skills_read with name ${name}`,
        },
      );
      stage = name + " companion";
      await proof.assertSessionToolCallEvidence(
        {},
        {
          ...read,
          expectedArguments: { name, relativePath },
          resultPattern: marker,
        },
      );
    }
    stage = "cross-skill traversal rejection";
    await proof.assertSessionToolPolicyDeniedEvidence(
      {},
      {
        sessionKey: negative,
        turnMarker: refusalTag,
        toolName: "skills_read",
        expectedArguments: { name: "companion-east", relativePath: traversal },
        resultPattern: "relativePath must stay inside the skill directory",
      },
    );
  } catch {
    // The Gateway helper can include transcript details and command arguments in errors.
    throw new Error(`No verified ${harness} evidence for ${stage} on revision ${revision}.`);
  }
  console.log(
    `Verified ${harness} revision ${revision}, release ${release.digest}, two instruction and companion reads, and one traversal refusal.`,
  );
}
