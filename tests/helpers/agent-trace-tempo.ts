import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

import { ensureImage } from "../../scripts/ci/image-pull.ts";
import { execFile as prepareExec } from "../../scripts/ci/prepare-command.ts";
import { waitUntil } from "./wait-for.ts";

const exec = promisify(execFile);

export async function startAgentTraceTempo(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "oce-test-tempo-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caFile = join(directory, "ca.pem");
  const keyFile = join(directory, "key.pem");
  const tokenFile = join(directory, "token");
  const config = join(directory, "tempo.yaml");
  const values = await readFile(
    new URL("../../deploy/helm/openclaw-observability-demo/values.yaml", import.meta.url),
    "utf8",
  );
  const image = /^ {2}tempo: (\S+@sha256:[0-9a-f]{64})$/m.exec(values)?.[1];
  assert.ok(image, "The observability demo chart must pin Tempo by digest.");
  await ensureImage(image, { execFile: prepareExec });
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    keyFile,
    "-out",
    caFile,
  ]);
  // The certificate key belongs only to this loopback fixture. Tempo runs as a non-root UID.
  await chmod(keyFile, 0o644);
  await writeFile(tokenFile, "synthetic-trace-reader");
  await writeFile(
    config,
    `server:
  http_listen_port: 3200
  http_tls_config:
    cert_file: /tmp/oce-trace-ca.pem
    key_file: /tmp/oce-trace-key.pem
distributor:
  receivers:
    otlp:
      protocols:
        http:
          endpoint: 0.0.0.0:4318
storage:
  trace:
    backend: local
    local:
      path: /tmp/oce-trace-blocks
    wal:
      path: /tmp/oce-trace-wal
ingester:
  trace_idle_period: 1s
  flush_check_period: 1s
`,
  );
  const created = await exec("docker", [
    "create",
    "--publish",
    "127.0.0.1::3200",
    "--publish",
    "127.0.0.1::4318",
    image,
    "-config.file=/tmp/oce-trace-config.yaml",
  ]);
  const container = created.stdout.trim();
  assert.match(container, /^[0-9a-f]{64}$/);
  t.after(async () => {
    await exec("docker", ["rm", "--force", "--volumes", container]);
  });
  await exec("docker", ["cp", caFile, container + ":/tmp/oce-trace-ca.pem"]);
  await exec("docker", ["cp", keyFile, container + ":/tmp/oce-trace-key.pem"]);
  await exec("docker", ["cp", config, container + ":/tmp/oce-trace-config.yaml"]);
  await exec("docker", ["start", container]);

  async function origin(port: number, protocol: string) {
    const mapping = await exec("docker", ["port", container, port + "/tcp"]);
    const address = mapping.stdout.trim();
    assert.match(address, /^127\.0\.0\.1:[1-9][0-9]*$/);
    return protocol + "://" + address;
  }

  const endpoint = await origin(3200, "https");
  await waitUntil(
    "the loopback Tempo query service to become ready",
    async () => {
      try {
        await exec("curl", ["--fail", "--silent", "--cacert", caFile, endpoint + "/ready"], {
          timeout: 2000,
        });
        return true;
      } catch {
        return false;
      }
    },
    { timeoutMs: 30_000, intervalMs: 500 },
  );
  return { endpoint, ingest: await origin(4318, "http"), caFile, tokenFile };
}
