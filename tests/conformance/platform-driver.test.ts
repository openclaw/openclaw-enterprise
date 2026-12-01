import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPlatformDrivers } from "../../apps/controller/src/drivers/platform/kerberos.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { routedOptions } from "../helpers/kubernetes-routed-options.ts";
import { routedRevision } from "../helpers/kubernetes-routed-scenarios.mjs";
import type { PlatformSecret } from "../../packages/contracts/src/index.ts";

test("Kerberos rejects a changed grant, a replay under a different Agent, and an unsigned policy", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "platform-approval-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const signingKeyPath = join(directory, "key");
  const approvalsPath = join(directory, "approvals");
  const key = randomBytes(32);
  await writeFile(signingKeyPath, key, { mode: 0o600 });
  const scope = {
    namespaceId: `ns_${randomUUID()}`,
    agentId: `agt_${randomUUID()}`,
    revisionId: `rev_${randomUUID()}`,
  };
  const digest = createHash("sha256").update(randomBytes(64)).digest("hex");
  const binding = {
    namespaceId: scope.namespaceId,
    agentId: scope.agentId,
    principal: "client@EXAMPLE.TEST",
    secretId: `sec_${randomUUID()}`,
    keytabSha256: digest,
  };
  const sign = async (bindings: (typeof binding)[], signingKey = key) => {
    const mac = createHmac("sha256", signingKey).update(JSON.stringify(bindings)).digest("hex");
    await writeFile(approvalsPath, JSON.stringify({ bindings, mac }), { mode: 0o600 });
  };
  await sign([binding]);
  const configuration = {
    realm: "EXAMPLE.TEST",
    kdc: "10.0.0.2",
    serviceAddress: "10.0.0.3",
    servicePort: 8080,
    companionImage: `registry.example.org/tickets@sha256:${"a".repeat(64)}`,
    approvalsPath,
    signingKeyPath,
  };
  const [driver] = await loadPlatformDrivers([
    { id: "tickets", implementation: "kerberos", configuration },
  ]);
  assert.ok(driver);
  // The test exercises signed policy verification. The production QA scenario
  // separately proves how Kubernetes Secret bytes and the KDC produce tickets.
  const source: PlatformSecret = {
    namespaceId: scope.namespaceId,
    id: binding.secretId,
    driverId: "owned-secret",
    version: "1",
    digest,
    backend: { namespaceName: "tenant", name: "source", uid: randomUUID(), key: "value" },
  };
  const saved = await driver.admit(scope, async () => source);
  assert.equal(await driver.authorize(saved), "allowed");
  assert.equal(JSON.stringify(saved).includes(signingKeyPath), false);
  assert.equal(await driver.authorize({ ...saved, agentId: `agt_${randomUUID()}` }), "withdrawn");
  const exposedPrivate = {
    ...saved,
    runtime: {
      ...saved.runtime,
      mounts: [
        ...saved.runtime.mounts,
        {
          target: "harness" as const,
          volume: "private",
          path: "/run/oce-platform/tickets/stolen",
          readOnly: true,
        },
      ],
    },
  };
  assert.equal(await driver.authorize(exposedPrivate), "withdrawn");
  await sign([{ ...binding, principal: "replacement@EXAMPLE.TEST" }]);
  assert.equal(await driver.authorize(saved), "withdrawn");
  await sign([binding], randomBytes(32));
  assert.equal(await driver.authorize(saved), "unavailable");
  await writeFile(approvalsPath, "{", { mode: 0o600 });
  assert.equal(await driver.authorize(saved), "unavailable");
  await rm(approvalsPath);
  assert.equal(await driver.authorize(saved), "unavailable");
  await assert.rejects(
    driver.admit(scope, async () => source),
    /cannot be verified/,
  );
  const [restarted] = await loadPlatformDrivers([
    { id: "tickets", implementation: "kerberos", configuration },
  ]);
  assert.ok(restarted);
  assert.equal(await restarted.authorize(saved), "unavailable");
  await restarted.cleanup(scope, saved, AbortSignal.timeout(1000));
  await sign([binding]);
  assert.equal(await driver.authorize(saved), "allowed");
  const [changed] = await loadPlatformDrivers([
    {
      id: "tickets",
      implementation: "kerberos",
      configuration: { ...configuration, kdc: "10.0.0.4" },
    },
  ]);
  assert.ok(changed);
  assert.equal(await changed.authorize(saved), "withdrawn");
  await sign([]);
  assert.equal(await driver.authorize(saved), "withdrawn");
  // Cleanup must remain possible after withdrawal and must never apply to a different revision.
  await driver.cleanup(scope, saved, AbortSignal.timeout(1000));
  await assert.rejects(
    driver.cleanup(
      { ...scope, revisionId: `rev_${randomUUID()}` },
      saved,
      AbortSignal.timeout(1000),
    ),
    /Kerberos approval for this Agent or keytab version is unavailable/,
  );
  const compute = new KubernetesComputeDriver(
    routedOptions({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        codexSeccompProfile: "openclaw/codex.json",
      },
    }),
  );
  const base = routedRevision(compute);
  const revision = {
    ...base,
    id: scope.revisionId,
    namespaceId: scope.namespaceId,
    agentId: scope.agentId,
    platform: [saved],
  };
  compute.admitPlatform(revision);
  // Compute must refuse a platform workload before touching Kubernetes when no verifier is installed.
  await assert.rejects(compute.prepareRevision(revision), { outcome: "unavailable" });
  assert.throws(
    () =>
      compute.admitPlatform({ ...revision, harness: { ...revision.harness, mode: "embedded" } }),
    /dedicated Kubernetes Codex Harness/,
  );
  assert.throws(
    () => compute.admitPlatform({ ...revision, sandboxDriverId: "openshell" }),
    /dedicated Kubernetes Codex Harness/,
  );
  const exposed = {
    ...saved,
    runtime: {
      ...saved.runtime,
      mounts: [
        ...saved.runtime.mounts,
        {
          target: "harness" as const,
          volume: "input",
          path: "/run/oce-platform/tickets/stolen",
          readOnly: true,
        },
      ],
    },
  };
  assert.throws(
    () => compute.admitPlatform({ ...revision, platform: [exposed] }),
    /Invalid or conflicting Platform runtime contribution/,
  );
});
