import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { registryImage } from "../fixture-support-images.ts";
import { record } from "../records.ts";

export function loopbackImageRegistry(owner: string, deadline: number) {
  assert.match(owner, /^[1-9][0-9]*-[1-9][0-9]*$/);
  function docker(
    args: string[],
    { capture = false, timeoutMs = 120_000 }: { capture?: boolean; timeoutMs?: number } = {},
  ) {
    const remaining = deadline - Date.now();
    assert.ok(remaining > 0, "Quickstart image preparation exceeded its deadline.");
    return execFileSync("docker", args, {
      encoding: "utf8",
      stdio: capture ? "pipe" : "inherit",
      timeout: Math.min(remaining, timeoutMs),
    });
  }

  function inspect(args: string[]) {
    const entries: unknown = JSON.parse(docker(args, { capture: true }));
    assert.ok(Array.isArray(entries));
    return record(entries[0]);
  }

  async function start() {
    const registry = docker(
      [
        "run",
        "--detach",
        "--name",
        `oce-quickstart-images-${owner}`,
        "--label",
        `openclaw.dev/quickstart-image-owner=${owner}`,
        "--publish",
        "127.0.0.1::5000",
        registryImage,
      ],
      { capture: true, timeoutMs: 300_000 },
    ).trim();
    assert.match(registry, /^[a-f0-9]{64}$/);
    const container = inspect(["inspect", registry]);
    const bindings = record(record(container.NetworkSettings).Ports)["5000/tcp"];
    assert.ok(Array.isArray(bindings));
    assert.equal(bindings.length, 1);
    const binding = record(bindings[0]);
    assert.equal(binding.HostIp, "127.0.0.1");
    const port = Number(binding.HostPort);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const endpoint = `127.0.0.1:${port}`;
    const readyDeadline = Math.min(deadline, Date.now() + 30_000);
    let ready = false;
    while (Date.now() < readyDeadline) {
      try {
        ready = (await fetch(`http://${endpoint}/v2/`, { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        ready = false;
      }
      if (ready) {
        break;
      }
      await delay(250);
    }
    assert.ok(ready, "The run-owned loopback registry did not become ready.");

    return endpoint;
  }
  function publish(endpoint: string, role: string, image: string, revision: string) {
    const repository = `${endpoint}/oce-${role}`;
    const tag = `${repository}:${owner}`;
    docker(["tag", image, tag]);
    docker(["push", tag], { timeoutMs: 300_000 });
    const pushed = inspect(["image", "inspect", tag]);
    assert.ok(Array.isArray(pushed.RepoDigests));
    const digests = pushed.RepoDigests.filter((value: unknown): value is string => {
      assert.ok(typeof value === "string");
      return value.startsWith(`${repository}@`);
    });
    assert.equal(digests.length, 1);
    const [digest] = digests;
    assert.ok(digest);
    assert.match(digest, /@sha256:[a-f0-9]{64}$/);
    const selected = inspect(["image", "inspect", digest]);
    const labels = record(record(selected.Config).Labels);
    assert.equal(labels["org.opencontainers.image.revision"], revision);
    return digest;
  }
  return { docker, start, publish };
}
