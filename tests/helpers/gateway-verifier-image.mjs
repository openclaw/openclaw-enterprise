// Registry-only input to the existing verifier fixture. Import image data, not
// a workload filesystem. Never attach a network or change an engine registry setting.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const digest = /^sha256:[a-f0-9]{64}$/u;
const localRef = /^127[.]0[.]0[.]1:([1-9][0-9]{0,4})\/[^:@\s]+@(sha256:[a-f0-9]{64})$/u;
const cacheMissPrerequisite =
  "A registry-only verifier needs Skopeo on PATH and space for image archives in the test temp directory and layers in the selected engine.";

export async function inspectVerifierImage(engine, ref) {
  try {
    const { stdout } = await engine(
      "image",
      "inspect",
      "--format",
      '{{.Id}} {{index .Config.Labels "org.openclaw.image.revision"}}',
      ref,
    );
    const [id, revision] = stdout.trim().split(" ");
    assert.match(id, /^(?:sha256:)?[a-f0-9]{64}$/u);
    return { id, revision };
  } catch (error) {
    // Never reinterpret a refused daemon connection, timeout or permission error as a cache miss.
    const message = typeof error.stderr === "string" ? error.stderr.trim() : "";
    if (
      [1, 125].includes(error.code) &&
      /(?:no such (?:image|object)(?::|\s)|(?:image not known|image not found|image does not exist)\.?$)/iu.test(
        message,
      )
    ) {
      return undefined;
    }
    throw error;
  }
}

export async function withRegistryVerifierImage(
  { engine, root, environment, state, image, revision },
  extract,
) {
  const match = localRef.exec(image);
  const registry = environment.OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER;
  assert.ok(
    match &&
      Number(match[1]) <= 65535 &&
      typeof registry === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(registry),
    "Select a running loopback registry container and its digest-pinned runtime",
  );
  // The explicit name or ID selects the container on this run's engine. As in
  // selectDevelopmentImageRegistry, unpublished ports do not count.
  const { stdout } = await engine(
    "container",
    "inspect",
    "--format",
    "{{.State.Running}} {{json .NetworkSettings.Ports}}",
    registry,
  );
  assert.ok(stdout.startsWith("true "), "The selected registry must be running");
  let matchedPort = false;
  for (const [port, bindings] of Object.entries(JSON.parse(stdout.slice(5)))) {
    for (const binding of bindings ?? []) {
      assert.equal(binding.HostIp, "127.0.0.1", "All published ports must be IPv4 loopback-only");
      const tcp = /^([1-9][0-9]{0,4})\/tcp$/u.exec(port);
      if (tcp && Number(tcp[1]) <= 65535 && binding.HostPort === match[1]) {
        matchedPort = true;
      }
    }
  }
  assert.ok(matchedPort, "The selected registry must publish the runtime's TCP port");

  // dev up already pulled and tagged this exact reference on its own node.
  const { stdout: nodeOwner } = await engine(
    "container",
    "inspect",
    "--format",
    '{{.Id}} {{.State.Running}} {{index .Config.Labels "k3d.cluster"}}',
    "k3d-" + state.cluster + "-server-0",
  );
  const [node, running, cluster] = nodeOwner.trim().split(" ");
  assert.match(node, /^[a-f0-9]{64}$/u);
  assert.equal(running, "true");
  assert.equal(cluster, state.cluster);
  const ctr = ["exec", node, "ctr", "-n", "k8s.io"];
  const { stdout: listing } = await engine(...ctr, "images", "list", "name==" + image);
  const targets = listing
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((fields) => fields[0] === image);
  assert.ok(
    targets.length === 1 && targets[0][2] === match[2],
    "The owned node must retain the selected platform manifest",
  );
  const manifestBytes = (await engine(...ctr, "content", "get", match[2])).stdout;
  assert.equal("sha256:" + createHash("sha256").update(manifestBytes).digest("hex"), match[2]);
  const manifest = JSON.parse(manifestBytes);
  assert.ok(
    manifest.schemaVersion === 2 &&
      Array.isArray(manifest.layers) &&
      [
        undefined,
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].includes(manifest.mediaType) &&
      !manifest.manifests &&
      digest.test(manifest.config?.digest),
  );
  const config = manifest.config.digest;
  const configBytes = (await engine(...ctr, "content", "get", config)).stdout;
  assert.equal("sha256:" + createHash("sha256").update(configBytes).digest("hex"), config);
  const record = JSON.parse(configBytes);
  assert.equal(record.os, "linux");
  assert.match(record.architecture ?? "", /^[a-z0-9_]+$/u);
  if (record.variant) {
    assert.match(record.variant, /^[a-z0-9_.-]+$/u);
  }
  assert.equal(record.config?.Labels?.["org.openclaw.image.revision"], revision);

  // Never rebind a tag or remove someone else's image. Use the verified config
  // ID directly if the daemon has the bytes under a different name.
  const cached = await inspectVerifierImage(engine, config);
  if (cached) {
    assert.equal("sha256:" + cached.id.replace(/^sha256:/u, ""), config);
    assert.equal(cached.revision, revision);
    return extract(cached.id);
  }
  const tmp = await mkdtemp(join(root, "verifier-image-"));
  const tag = "localhost/oce-fixture-verifier:" + randomUUID();
  const archive = join(tmp, "image.tar");
  const sourceArchive = join(tmp, "source.tar");
  let loading = false;
  try {
    assert.equal(await inspectVerifierImage(engine, tag), undefined);
    const env = { PATH: environment.PATH, HOME: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: tmp };
    try {
      await execute("skopeo", ["--version"], { env, timeout: 5000 });
    } catch {
      throw new Error(cacheMissPrerequisite);
    }
    // Export the node's bytes without changing its tags or reconnecting the
    // registry. Never load its OCI names into the host engine.
    const output = await open(sourceArchive, "wx", 0o600);
    try {
      const platform = [record.os, record.architecture, record.variant].filter(Boolean).join("/");
      const child = spawn(
        state.containerEngine,
        [
          ...ctr,
          "images",
          "export",
          "--local",
          "--skip-manifest-json",
          "--platform",
          platform,
          "-",
          image,
        ],
        {
          env: environment,
          stdio: ["ignore", output.fd, "ignore"],
          timeout: 240000,
          killSignal: "SIGKILL",
        },
      );
      const [code] = await once(child, "close");
      assert.equal(code, 0, "Failed to export the selected node image. " + cacheMissPrerequisite);
    } finally {
      await output.close();
    }
    const { stdout: index } = await execute("tar", ["-xOf", sourceArchive, "index.json"], {
      env,
      timeout: 120000,
      maxBuffer: 4 << 20,
    });
    assert.deepEqual(
      JSON.parse(index).manifests.map((descriptor) => descriptor.digest),
      [match[2]],
    );
    // Local transports only. Do not permit descriptor URLs to supply missing layers.
    assert.ok([manifest.config, ...manifest.layers].every((entry) => !entry.urls?.length));
    try {
      await execute(
        "skopeo",
        ["copy", "oci-archive:" + sourceArchive, "docker-archive:" + archive + ":" + tag],
        { env, timeout: 240000, maxBuffer: 4 << 20 },
      );
    } catch {
      throw new Error("Failed to convert the selected node image. " + cacheMissPrerequisite);
    }
    await rm(sourceArchive);
    // Inspect the load plan before giving it to the engine. Never let an archive
    // introduce the selected reference or replace a preexisting host tag.
    const { stdout: plan } = await execute("tar", ["-xOf", archive, "manifest.json"], {
      env: { PATH: environment.PATH },
      timeout: 120000,
      maxBuffer: 4 << 20,
    });
    const entries = JSON.parse(plan);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].RepoTags, [tag]);
    assert.ok(
      [config.slice(7) + ".json", "blobs/sha256/" + config.slice(7)].includes(entries[0].Config),
      "Archive config must be the selected immutable config",
    );
    assert.equal(await inspectVerifierImage(engine, tag), undefined);
    loading = true;
    await engine("load", "--input", archive);
    const loaded = await inspectVerifierImage(engine, tag);
    assert.ok(
      loaded &&
        "sha256:" + loaded.id.replace(/^sha256:/u, "") === config &&
        loaded.revision === revision,
      "The imported verifier must match the selected config and pinned OpenClaw revision",
    );
    await rm(archive);
    return await extract(loaded.id);
  } finally {
    try {
      if (loading) {
        const loaded = await inspectVerifierImage(engine, tag);
        if (loaded) {
          assert.equal(
            "sha256:" + loaded.id.replace(/^sha256:/u, ""),
            config,
            "Refusing to remove a changed verifier tag",
          );
          await engine("image", "rm", "--no-prune", tag);
        }
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
