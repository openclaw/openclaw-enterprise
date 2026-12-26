import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { loopbackImageRegistry } from "./loopback-image-registry.ts";
import { loadRuntimeArtifact, runtimeArtifactSelection } from "../runtime-artifact.ts";
import { record } from "../records.ts";

const selection = runtimeArtifactSelection(process.env);
assert.ok(selection, "The quickstart requires its same-run runtime artifact.");
assert.match(process.env.GITHUB_RUN_ATTEMPT ?? "", /^[1-9][0-9]*$/);
const githubEnv = process.env.GITHUB_ENV;
assert.ok(githubEnv, "GitHub Actions environment output is required.");
const owner = `${selection.runId}-${process.env.GITHUB_RUN_ATTEMPT}`;
const runtimeTag = `localhost/oce-quickstart/runtime:${owner}`;
const controllerTag = `localhost/oce-quickstart/controller:${owner}`;
const deadline = Date.now() + 30 * 60_000;

const { docker, start, publish } = loopbackImageRegistry(owner, deadline);

const runtime = await loadRuntimeArtifact(
  { ...selection, tag: runtimeTag },
  Date.now() + 10 * 60_000,
);
try {
  const manifest: unknown = JSON.parse(
    await readFile(new URL("../test-suites/images-packaging.json", import.meta.url), "utf8"),
  );
  const { NODE_BASE_IMAGE: nodeBase } = record(record(record(manifest).prepare).defaultEnv);
  assert.ok(typeof nodeBase === "string");
  assert.match(nodeBase, /@sha256:[a-f0-9]{64}$/);
  docker(
    [
      "buildx",
      "build",
      "--load",
      "--provenance=false",
      "--sbom=false",
      "--target",
      "runtime",
      "--build-arg",
      `NODE_BASE_IMAGE=${nodeBase}`,
      "--build-arg",
      `OCC_BUILD_REVISION=${selection.sourceSha}`,
      "--label",
      `org.opencontainers.image.revision=${selection.sourceSha}`,
      "--tag",
      controllerTag,
      ".",
    ],
    { timeoutMs: 20 * 60_000 },
  );

  // A loopback registry records real RepoDigests on both legacy and containerd
  // Docker stores. The launcher requires a complete, immutable, source-matched pair.
  const endpoint = await start();
  const references: Partial<Record<"controller" | "runtime", string>> = {};
  for (const [role, image] of [
    ["controller", controllerTag],
    ["runtime", runtimeTag],
  ] as const) {
    references[role] = publish(endpoint, role, image, selection.sourceSha);
  }
  // Export neither selection until both immutable references resolve locally.
  assert.ok(references.controller && references.runtime);
  await appendFile(
    githubEnv,
    `OCC_DEVELOPMENT_CONTROLLER_IMAGE=${references.controller}\nOCC_KUBERNETES_RUNTIME_IMAGE=${references.runtime}\n`,
  );
  process.stdout.write(`${JSON.stringify({ sourceSha: selection.sourceSha, ...references })}\n`);
} finally {
  await runtime.cleanup();
}
