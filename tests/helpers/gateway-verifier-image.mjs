// Registry-only input to the existing verifier fixture. Import image data, not
// a workload filesystem. Never attach a network or change an engine registry setting.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { registryImage } from "../../scripts/ci/fixture-support-images.ts";

const execute = promisify(execFile);
const digest = /^sha256:[a-f0-9]{64}$/u;
const part = "[a-z0-9]+(?:(?:[.]|_{1,2}|-+)[a-z0-9]+)*";
const localRef = new RegExp(
  `^127[.]0[.]0[.]1:([1-9][0-9]{0,4})/${part}(?:/${part})*@(sha256:[a-f0-9]{64})$`,
  "u",
);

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
  const owner = environment.GITHUB_RUN_ID + "-" + environment.GITHUB_RUN_ATTEMPT;
  assert.ok(
    match &&
      Number(match[1]) <= 65535 &&
      typeof registry === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(registry) &&
      /^[1-9][0-9]*-[1-9][0-9]*$/u.test(owner),
    "Missing a run-owned registry and a digest-pinned loopback runtime",
  );
  const { stdout: identity } = await engine(
    "container",
    "inspect",
    "--format",
    '{{.State.Running}} {{.Name}} {{index .Config.Labels "openclaw.dev/quickstart-image-owner"}} {{.Config.Image}}',
    registry,
  );
  const [running, name, label, source] = identity.trim().split(" ");
  assert.ok(
    running === "true" &&
      name.replace(/^\//u, "") === "oce-quickstart-images-" + owner &&
      label === owner &&
      source === registryImage,
    "The selected registry must be the running fixture registry",
  );
  const ports = JSON.parse(
    (await engine("container", "inspect", "--format", "{{json .NetworkSettings.Ports}}", registry))
      .stdout,
  );
  assert.deepEqual(
    Object.values(ports).flatMap((bindings) => bindings ?? []),
    [{ HostIp: "127.0.0.1", HostPort: match[1] }],
  );
  assert.deepEqual(ports["5000/tcp"], [{ HostIp: "127.0.0.1", HostPort: match[1] }]);

  // Local Setup has already pulled and tagged the exact manifest on this node.
  // The two content reads are bounded, immutable metadata reads, not a mount or a new pull.
  const node = "k3d-" + state.cluster + "-server-0";
  const { stdout: nodeOwner } = await engine(
    "container",
    "inspect",
    "--format",
    '{{.State.Running}} {{index .Config.Labels "k3d.cluster"}}',
    node,
  );
  assert.equal(nodeOwner.trim(), "true " + state.cluster);
  const { stdout: listing } = await engine(
    "exec",
    node,
    "ctr",
    "-n",
    "k8s.io",
    "images",
    "list",
    "name==" + image,
  );
  const targets = listing
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((fields) => fields[0] === image);
  assert.ok(
    targets.length === 1 && targets[0][2] === match[2],
    "The owned node must retain the selected platform manifest",
  );
  const manifestBytes = (
    await engine("exec", node, "ctr", "-n", "k8s.io", "content", "get", match[2])
  ).stdout;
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
  const configBytes = (await engine("exec", node, "ctr", "-n", "k8s.io", "content", "get", config))
    .stdout;
  assert.equal("sha256:" + createHash("sha256").update(configBytes).digest("hex"), config);
  const record = JSON.parse(configBytes);
  assert.equal(record.os, "linux");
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
  const auth = join(tmp, "auth.json");
  let loading = false;
  try {
    assert.equal(await inspectVerifierImage(engine, tag), undefined);
    await writeFile(auth, '{"auths":{}}', { flag: "wx", mode: 0o600 });
    // skopeo verifies the source manifest/layers by digest. Only this loopback
    // source uses HTTP. The archive contains exactly one new fixture tag.
    await execute(
      "skopeo",
      [
        "copy",
        "--src-no-creds",
        "--src-tls-verify=false",
        "--authfile",
        auth,
        "docker://" + image,
        "docker-archive:" + archive + ":" + tag,
      ],
      {
        env: {
          PATH: environment.PATH,
          HOME: tmp,
          TMPDIR: tmp,
          DOCKER_CONFIG: tmp,
          XDG_CONFIG_HOME: tmp,
          XDG_RUNTIME_DIR: tmp,
          REGISTRY_AUTH_FILE: auth,
        },
        timeout: 240000,
        maxBuffer: 4 << 20,
      },
    );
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
