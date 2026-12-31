// Registry-only input to the existing verifier fixture. Import image data, not
// a workload filesystem. Never attach a network or change an engine registry setting.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const digest = /^sha256:[a-f0-9]{64}$/u;
const localRef = /^127[.]0[.]0[.]1:([1-9][0-9]{0,4})\/([^:@\s]+)@(sha256:[a-f0-9]{64})$/u;
const cacheMissPrerequisite =
  "A registry-only verifier needs Skopeo on PATH, temp space for compressed blobs and a Docker archive, and engine space for the loaded layers.";

class LayerError extends Error {}

// Raw transport errors can contain the request path or local filenames.
function safeLayerError(error, signal) {
  if (error instanceof LayerError) {
    return error;
  }
  if (signal.aborted) {
    return new Error("Verifier layer transfer deadline exceeded");
  }
  if (["ENOSPC", "EDQUOT"].includes(error.code)) {
    return new Error("Insufficient verifier scratch space");
  }
  return new Error("Verifier layer transfer failed");
}

// node:http with an explicit IPv4 address and no pooled/proxy agent sends a
// single GET. No credentials, redirect handling, registry config or fallback.
async function stageLayer(port, repositoryPath, layer, directory, signal) {
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      get(
        {
          hostname: "127.0.0.1",
          family: 4,
          port,
          agent: false,
          signal,
          path: "/v2/" + repositoryPath + "/blobs/" + layer.digest,
        },
        resolve,
      ).on("error", reject);
    });
    if (response.statusCode !== 200) {
      throw new LayerError("Verifier layer GET: HTTP " + response.statusCode);
    }
    const length = response.headers["content-length"];
    if (length !== undefined && length !== String(layer.size)) {
      throw new LayerError("Verifier layer Content-Length differs from its descriptor");
    }
    const hash = createHash("sha256");
    let received = 0;
    await pipeline(
      response,
      async function* bounded(input) {
        for await (const chunk of input) {
          received += chunk.length;
          if (received > layer.size) {
            throw new LayerError("Verifier layer exceeds its descriptor size");
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(join(directory, layer.digest.slice(7)), { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (received !== layer.size) {
      throw new LayerError("Verifier layer is shorter than its descriptor");
    }
    if ("sha256:" + hash.digest("hex") !== layer.digest) {
      throw new LayerError("Verifier layer digest mismatch");
    }
  } catch (error) {
    throw safeLayerError(error, signal);
  } finally {
    response?.destroy();
  }
}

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
  const [, hostPort, repository, manifestDigest] = match;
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
      if (tcp && Number(tcp[1]) <= 65535 && binding.HostPort === hostPort) {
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
    targets.length === 1 && targets[0][2] === manifestDigest,
    "The owned node must retain the selected platform manifest",
  );
  const manifestBytes = (await engine(...ctr, "content", "get", manifestDigest)).stdout;
  assert.ok(
    "sha256:" + createHash("sha256").update(manifestBytes).digest("hex") === manifestDigest,
    "Verifier node manifest digest mismatch",
  );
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
  assert.ok(
    "sha256:" + createHash("sha256").update(configBytes).digest("hex") === config,
    "Verifier node config digest mismatch",
  );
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
  const source = join(tmp, "source");
  let loading = false;
  try {
    assert.equal(await inspectVerifierImage(engine, tag), undefined);
    const env = { PATH: environment.PATH, HOME: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: tmp };
    try {
      await execute("skopeo", ["--version"], { env, timeout: 5000 });
    } catch {
      throw new Error(cacheMissPrerequisite);
    }
    // dir: reads manifest.json and hex-digest files. Stage only the exact
    // config and the distinct layers authorized by the already verified manifest.
    const segments = repository.split("/");
    assert.ok(
      segments.every((part) => part && part !== "." && part !== ".."),
      "Invalid verifier repository path",
    );
    const repositoryPath = segments.map(encodeURIComponent).join("/");
    const sizes = new Map();
    for (const entry of [manifest.config, ...manifest.layers]) {
      assert.ok(
        typeof entry?.digest === "string" &&
          digest.test(entry.digest) &&
          Number.isSafeInteger(entry.size) &&
          entry.size >= 0 &&
          (entry.urls === undefined || (Array.isArray(entry.urls) && entry.urls.length === 0)),
        "Invalid verifier blob descriptor or external URL",
      );
      assert.ok(
        !sizes.has(entry.digest) || sizes.get(entry.digest) === entry.size,
        "Conflicting verifier blob sizes",
      );
      sizes.set(entry.digest, entry.size);
    }
    assert.ok(
      Buffer.byteLength(configBytes) === sizes.get(config),
      "Verifier node config size mismatch",
    );
    await mkdir(source, { mode: 0o700 });
    const privateFile = { flag: "wx", mode: 0o600 };
    await writeFile(join(source, "manifest.json"), manifestBytes, privateFile);
    await writeFile(join(source, config.slice(7)), configBytes, privateFile);
    sizes.delete(config);
    const deadline = AbortSignal.timeout(240000);
    for (const [digest, size] of sizes) {
      await stageLayer(hostPort, repositoryPath, { digest, size }, source, deadline);
    }
    try {
      await execute("skopeo", ["copy", "dir:" + source, "docker-archive:" + archive + ":" + tag], {
        env,
        timeout: 240000,
        maxBuffer: 4 << 20,
      });
    } catch {
      throw new Error("Verifier archive conversion failed. " + cacheMissPrerequisite);
    }
    await rm(source, { recursive: true });
    // Inspect the load plan before giving it to the engine. Never let an archive
    // introduce the selected reference or replace a preexisting host tag.
    async function archiveMember(name) {
      try {
        return (
          await execute("tar", ["-xOf", archive, name], {
            env,
            encoding: "buffer",
            timeout: 120000,
            maxBuffer: 4 << 20,
          })
        ).stdout;
      } catch {
        throw new Error("Verifier archive member read failed");
      }
    }
    let entries;
    try {
      entries = JSON.parse((await archiveMember("manifest.json")).toString("utf8"));
    } catch {
      throw new Error("Verifier archive load plan unreadable");
    }
    assert.ok(
      Array.isArray(entries) &&
        entries.length === 1 &&
        Array.isArray(entries[0]?.RepoTags) &&
        entries[0].RepoTags.length === 1 &&
        entries[0].RepoTags[0] === tag,
      "Verifier archive must contain only its fixture tag",
    );
    assert.ok(
      [config.slice(7) + ".json", "blobs/sha256/" + config.slice(7)].includes(entries[0].Config),
      "Archive config must be the selected immutable config",
    );
    assert.ok(
      (await archiveMember(entries[0].Config)).equals(Buffer.from(configBytes)),
      "Verifier archive config bytes differ from the selected config",
    );
    assert.equal(await inspectVerifierImage(engine, tag), undefined);
    loading = true;
    try {
      await engine("load", "--input", archive);
    } catch {
      throw new Error("Verifier archive engine load failed. Check available engine space.");
    }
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
