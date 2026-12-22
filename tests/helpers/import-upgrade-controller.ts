import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { record } from "../../scripts/ci/records.ts";

const execute = promisify(execFile);

export async function importUpgradeController(clusterName: string, candidateImage: string) {
  assert.match(clusterName, /^occ-dev-qa-k-[a-z0-9-]+$/);
  const image = /^127\.0\.0\.1:([1-9][0-9]*)\/(oce-upgrade-controller@sha256:[0-9a-f]{64})$/.exec(
    candidateImage,
  );
  assert.ok(image, "Expected a controller digest in the run's loopback registry");
  const node = `k3d-${clusterName}-server-0`;
  const network = `k3d-${clusterName}`;
  const docker = async (...args: string[]) =>
    (
      await execute("docker", args, { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })
    ).stdout.trim();
  const owner = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  assert.match(owner, /^[1-9][0-9]*-[1-9][0-9]*$/);
  const registry = `oce-quickstart-images-${owner}`;
  assert.equal(
    await docker(
      "inspect",
      "--format",
      '{{ index .Config.Labels "openclaw.dev/quickstart-image-owner" }}',
      registry,
    ),
    owner,
  );
  assert.equal(await docker("port", registry, "5000/tcp"), `127.0.0.1:${image[1]}`);
  // The node's 127.0.0.1 is separate from the host's. Attach the run-owned
  // registry just for the pull, then preserve the selected name at that digest.
  await docker("network", "connect", network, registry);
  try {
    const networks = record(
      JSON.parse(
        await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", registry),
      ),
    );
    const address = record(networks[network]).IPAddress;
    assert.ok(typeof address === "string" && /^\d+(?:\.\d+){3}$/.test(address));
    const source = `${address}:5000/${image[2]}`;
    const ctr = (...args: string[]) =>
      docker("exec", node, "ctr", "-n", "k8s.io", "images", ...args);
    await ctr("pull", "--plain-http", source);
    await ctr("tag", source, candidateImage);
    assert.ok((await ctr("list", "--quiet")).split("\n").includes(candidateImage));
  } finally {
    await docker("network", "disconnect", network, registry);
  }
}
