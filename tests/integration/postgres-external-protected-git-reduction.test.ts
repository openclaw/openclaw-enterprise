import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { join } from "node:path";
import test from "node:test";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import { protectedDriverPackage } from "../helpers/protected-driver-package.ts";
import {
  createCapabilityPeer,
  externalGitJourney,
  journeyOptions,
} from "./postgres-external-protected-git-support.ts";

test(
  "a capable external Driver reduces Git on the original running execution through cleanup and worker replacement",
  journeyOptions,
  externalGitJourney(import.meta.url, "reducible-installation"),
);

test(
  "a capable external Driver reduces finite Git binding removal on the original execution across worker replacement",
  journeyOptions,
  externalGitJourney(import.meta.url, "reducible-installation", false, true),
);

test(
  "a capable external Driver settles committed finite removal while Stop remains pending",
  journeyOptions,
  externalGitJourney(import.meta.url, "reducible-installation", false, true, true),
);

// Loopback transport proof: the counterpart, not an apply acknowledgment, owns the policy.
// The PostgreSQL journey above separately proves the worker, session and provider lifecycle.
test("external Git reduction authenticates and observes exact policy without mutation replay", async (t) => {
  const tls = await createTlsMaterial(t);
  const { entry } = await protectedDriverPackage(t, "reduction-rpc", "repository-git");
  const adapter = (await import(
    join(entry, "repository-git.mjs")
  )) as typeof import("../fixtures/driver-packages/protected-execution-driver/repository-git.ts");
  const origin = await listen(t, adapter.createCounterpart(tls));
  const discovery = createCapabilityPeer(tls, "github_installation", false, true);
  const capabilityOrigin = await listen(t, discovery.server);
  const driver = adapter.createDriver({
    id: "reduction-rpc",
    implementation: "reduction-rpc",
    configuration: {
      origin,
      peerOrigin: origin,
      capabilityOrigin,
      certFile: tls.certFile,
      releaseKey: "unused-in-policy-rpc",
      policyReduction: true,
    },
  });
  const proxy = driver.capabilities.credential_proxy!;
  // None of the material or business-operation ports participates in policy reduction.
  const authority = new Proxy(
    {},
    {
      get() {
        throw new Error("Policy reduction must not use material authority");
      },
    },
  ) as import("../../packages/contracts/src/index.ts").ProtectedRepositoryGitAuthority;
  const binding = await proxy.bindRepositoryGit!(authority);
  t.after(() => binding.close());
  const reducer = proxy.policyReduction!;
  assert.equal(reducer.version, 2);
  if (reducer.version !== 2) {
    throw new Error("Expected reduction v2");
  }
  await reducer.assertAvailable(t.signal);
  const plan: import("../../packages/contracts/src/index.ts").ProxyPlan = {
    id: randomUUID(),
    generation: 1,
    execution: {
      installationId: "ins_" + randomUUID(),
      namespaceId: "ns_" + randomUUID(),
      agentId: "agt_" + randomUUID(),
      servicePrincipalId: "sp_" + randomUUID(),
      revisionId: "rev_" + randomUUID(),
      executionId: randomUUID(),
    },
    sandboxDriverId: "reduction-rpc",
    egressDriverId: "reduction-rpc",
    driver: {
      id: "reduction-rpc",
      implementation: "reduction-rpc",
      configurationId: "a".repeat(64),
    },
    policyReductionVersion: 2,
    repositoryGit: {
      driver: { id: "repo", implementation: "github" },
      deadlineWallMs: Date.now() + 60000,
      bindings: [
        {
          backendId: "repo",
          repositoryRef: "repository",
          profile: "git-write",
          grant: { providerInstanceId: "provider", repositoryId: "1", grantId: "grant" },
        },
      ],
    },
    routes: [],
  };
  // This adapter's configure operation consumes only the exact plan. No runtime release is claimed.
  const context = {
    plan,
    signal: t.signal,
  } as import("../../packages/contracts/src/index.ts").ProxyRevisionContext;
  await proxy.configureRevision(context);
  const initial = await adapter.peer.observePolicy();
  const { repositoryGit, ...remaining } = plan;
  assert.ok(repositoryGit);
  const operation: import("../../packages/contracts/src/index.ts").CredentialPolicyReduction = {
    version: 2,
    operationId: randomUUID(),
    expected: initial,
    retained: { ...remaining, generation: 2 },
  };
  adapter.peer.reduction.loseReply = true;
  await assert.rejects(reducer.apply(context, operation), /socket hang up/);
  adapter.peer.reduction.hideObservation = true;
  assert.equal(
    await reducer.observe(context, operation),
    undefined,
    "missing evidence cannot become a successful observation",
  );
  adapter.peer.reduction.hideObservation = false;
  const observed = await reducer.observe(context, operation);
  assert.deepEqual(observed?.installation.plan, operation.retained);
  assert.equal(observed?.installation.sandboxId, initial.sandboxId);
  assert.deepEqual(observed?.installation.plan.execution, initial.plan.execution);
  assert.equal(adapter.peer.reduction.attempts, 1);
  assert.equal(adapter.peer.reduction.applies, 1);
  // Observation is authenticated; possession of the URL does not expose the installation.
  const certificate = await readFile(tls.certFile);
  const unauthorized = await new Promise<number | undefined>((resolve, reject) => {
    get(
      new URL("/policy-reduction/" + operation.operationId, origin),
      { ca: certificate, agent: false },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    ).once("error", reject);
  });
  assert.equal(unauthorized, 403);
  await assert.rejects(proxy.configureRevision(context), /exactly one execution/);
  await assert.rejects(reducer.apply(context, operation), /502.*204|204/);
  assert.equal(adapter.peer.reduction.attempts, 2, "duplicate POST reaches the recipient");
  assert.equal(adapter.peer.reduction.applies, 1, "duplicate operation cannot mutate policy");
  assert.deepEqual(
    adapter.peer.reduction.requests.map((entry) => entry.operation),
    [operation, operation],
  );
  assert.deepEqual(adapter.peer.reduction.applied, [
    { operationId: operation.operationId, installation: observed!.installation },
  ]);
  t.diagnostic("deliberate duplicate: attempts=2 applies=1");
  assert.deepEqual(await reducer.observe(context, operation), observed);
  await assert.rejects(
    reducer.apply(context, {
      ...operation,
      operationId: randomUUID(),
      expected: { ...observed!.installation, sandboxId: randomUUID() },
    }),
    /204/,
  );
  assert.equal(
    adapter.peer.reduction.applies,
    1,
    "a different recipient cannot change the reduced policy",
  );
  assert.equal(adapter.peer.reduction.attempts, 3, "wrong-recipient POST is also counted");
});
