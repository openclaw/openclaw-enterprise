import {
  requireConfiguration,
  ConfigurationValidationError as SharedConfigurationValidationError,
} from "../../packages/contracts/src/index.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import {
  KubernetesSecretDriver,
  SecretBackendUnavailableError,
  SecretOwnershipError,
  SecretValidationError,
} from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import { withMutationDeadline } from "../../apps/controller/src/admission/mutation-deadline.ts";
import { withComputeAbortSignal } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import {
  controlledRequestTimeouts,
  MINIMUM_SEND_BUDGET_MS,
  READ_RETRY_PAUSES_MS,
  frozenClock,
  nextTurns,
  settlement,
  untilSent,
  withRetryTimers,
} from "../helpers/kubernetes-core-api.ts";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import type { PrivateSecretRef } from "../../packages/contracts/src/index.ts";

function storage() {
  const client = new FakeSecretCoreV1Api();
  const driver = new KubernetesSecretDriver(
    { authentication: { mode: "inCluster" } },
    { id: "secret-kubernetes", implementation: "occ/kubernetes-secret" },
  );
  assert.equal(Reflect.set(driver, "client", Promise.resolve(client)), true);
  const secret = { installationId: "ins_" + randomUUID(), id: randomUUID() };
  const createFresh = () => driver.create(secret, "stored-value");
  return { client, driver, secret, createFresh };
}

async function storedSecret() {
  const setup = storage();
  await setup.createFresh();
  const [address] = setup.client.secrets.keys();
  assert.ok(address);
  return { ...setup, address };
}

test("Kubernetes custody refuses a different owner even at the expected address", async () => {
  const { client, driver, secret } = await storedSecret();
  const [stored] = client.secrets.values();
  assert.ok(stored?.metadata.annotations);
  stored.metadata.annotations["openclaw.dev/private-secret-id"] = randomUUID();
  await assert.rejects(
    driver.withValue(secret, async () => assert.fail("foreign value")),
    SecretOwnershipError,
  );
  await assert.rejects(driver.update(secret, "replacement"), SecretOwnershipError);
  await assert.rejects(driver.delete(secret), SecretOwnershipError);
  assert.equal(client.calls.replaceNamespacedSecret, 0);
  assert.deepEqual(client.deletes, []);
});

test("cleanup of a refused create cannot delete a replacement under the same name", async () => {
  const { client, createFresh } = storage();
  const create = client.createNamespacedSecret.bind(client);
  client.createNamespacedSecret = async (request) => {
    // Admission removed the owner annotation. Another writer then replaced that object.
    const observed = await create(request);
    assert.ok(observed.metadata.annotations);
    delete observed.metadata.annotations["openclaw.dev/private-secret-id"];
    const [stored] = client.secrets.values();
    assert.ok(stored);
    stored.metadata.uid = "replacement";
    return observed;
  };
  await assert.rejects(createFresh, SecretBackendUnavailableError);
  assert.deepEqual(client.deletes, [{ uid: "uid-1", resourceVersion: "1" }]);
  assert.equal(client.secrets.size, 1);
});
test("kubernetes-secret-driver refuses unknown options and implementations", () => {
  const authentication = { mode: "inCluster" } as const;
  for (const options of [
    undefined,
    { authentication, clients: {} },
    { authentication, namespace: "default" },
  ]) {
    assert.throws(
      () => requireConfiguration(KubernetesSecretDriver, options),
      SharedConfigurationValidationError,
    );
  }
  assert.throws(
    () => new KubernetesSecretDriver({ authentication }, { implementation: "occ/other-secret" }),
    SecretValidationError,
  );
});

test("kubernetes-secret-driver rejects malformed or oversized stored values on transient use", async () => {
  const { client, driver } = storage();
  const ref = { installationId: `ins_${randomUUID()}`, id: "fixture-grant" };
  const original = "\uFEFFrotated-value";
  await driver.create(ref, original);
  assert.equal(await driver.withValue(ref, async (value) => value), original);
  const [stored] = client.secrets.values();
  assert.ok(stored);

  for (const encoded of [
    "",
    "not-base64!",
    "c2FmZS12YWx1ZQ==\n",
    // "a" with nonzero padding bits; its canonical form is "YQ==".
    "YR==",
    Buffer.from([0xff]).toString("base64"),
    Buffer.from("value\0suffix").toString("base64"),
    Buffer.alloc(65_537, "x").toString("base64"),
  ]) {
    stored.data.value = encoded;
    await assert.rejects(
      driver.withValue(ref, async () => assert.fail("invalid value must not be used")),
      SecretBackendUnavailableError,
    );
  }
});

test("private custody admits one replacement of an observed credential", async () => {
  const { client, driver } = storage();
  const ref = { installationId: `ins_${randomUUID()}`, id: "fixture-grant" };
  await driver.create(ref, "current");
  await assert.rejects(driver.compareAndSwap(ref, "", "refused"), SecretValidationError);
  assert.equal(await driver.compareAndSwap(ref, "stale", "refused"), false);
  assert.equal(client.calls.replaceNamespacedSecret, 0);
  // Both writes start from the same value. The Driver supplies Kubernetes' version precondition.
  const results = await Promise.all([
    driver.compareAndSwap(ref, "current", "first"),
    driver.compareAndSwap(ref, "current", "second"),
  ]);
  assert.deepEqual([...results].sort(), [false, true]);
  assert.equal(
    await driver.withValue(ref, async (value) => value),
    results[0] ? "first" : "second",
  );
});

test("kubernetes-secret-driver delete reports inaccessible backends instead of idempotent success", async (t) => {
  // The read's own 10 s deadline fires on demand, so the timeout case does not wait for it.
  const timeouts = controlledRequestTimeouts(t);
  for (const failure of [403, 500, "timeout"]) {
    const { client, address, driver, secret } = await storedSecret();
    const readCountBeforeDelete = client.reads;
    if (failure === "timeout") {
      client.readSecretStalls = true;
      const result = driver.delete(secret);
      try {
        await untilSent(() => client.reads > readCountBeforeDelete, "the read");
        timeouts.fireLatest();
        await assert.rejects(
          result,
          (error) =>
            error instanceof SecretBackendUnavailableError &&
            error.message === "The Kubernetes Secret read outcome is unknown after timeout.",
        );
      } finally {
        timeouts.fireAll();
        await result.catch(() => {});
      }
    } else {
      client.readSecretFailureCodes.push(...Array.from({ length: 6 }, () => failure));
      await assert.rejects(
        () => withRetryTimers(() => driver.delete(secret)),
        SecretBackendUnavailableError,
      );
    }
    assert.equal(client.secrets.has(address), true);
    assert.deepEqual(client.deletes, []);
    assert.ok(client.reads > readCountBeforeDelete);
  }
  const { client, driver, secret } = await storedSecret();
  client.readSecretFailureCodes.push(403);
  const reads = client.reads;
  await assert.rejects(
    () => driver.withValue(secret, async (value) => value),
    (error) =>
      error instanceof SecretBackendUnavailableError && /not authorized/.test(error.message),
  );
  assert.equal(client.reads - reads, 1);

  // An API delete must erase material before a finalizer can hold the object. Retrying
  // an already erased object must not issue a second replacement.
  const held = await storedSecret();
  const stored = held.client.secrets.get(held.address);
  assert.ok(stored);
  stored.metadata.finalizers = ["example.test/hold"];
  await assert.rejects(held.driver.delete(held.secret), SecretBackendUnavailableError);
  const erased = held.client.secrets.get(held.address)?.data.value;
  assert.ok(erased);
  assert.equal(Buffer.from(erased, "base64").toString("utf8"), JSON.stringify({ removed: true }));
  assert.equal(held.client.calls.replaceNamespacedSecret, 1);
  await assert.rejects(held.driver.delete(held.secret), SecretBackendUnavailableError);
  assert.equal(held.client.calls.replaceNamespacedSecret, 1);

  // Worker cleanup has only get/delete in production. It must not require update.
  const cleanup = await storedSecret();
  const worker = new KubernetesSecretDriver(
    { authentication: { mode: "inCluster" } },
    { id: cleanup.driver.id, role: "worker" },
  );
  assert.equal(Reflect.set(worker, "client", Promise.resolve(cleanup.client)), true);
  await worker.delete(cleanup.secret);
  assert.equal(cleanup.client.calls.replaceNamespacedSecret, 0);
  assert.equal(cleanup.client.secrets.has(cleanup.address), false);
});

test("kubernetes-secret-driver retries 429, 5xx and dropped reads on the pause schedule", async () => {
  for (const failure of ["dropped", 429, 500, 503]) {
    const { client, driver, secret } = await storedSecret();

    // Five failures, then an answer: the read succeeds after the five scheduled pauses.
    client.readSecretFailureCodes.push(...Array.from({ length: 5 }, () => failure));
    let reads = client.reads;
    let pauses: number[] = [];
    assert.deepEqual(
      await withRetryTimers(() => driver.withValue(secret, async (value) => value), pauses),
      "stored-value",
      String(failure),
    );
    assert.equal(client.reads - reads, 6, String(failure));
    assert.deepEqual(pauses, READ_RETRY_PAUSES_MS, String(failure));

    // A sixth failure ends the read once the schedule is spent.
    client.readSecretFailureCodes.push(...Array.from({ length: 6 }, () => failure));
    reads = client.reads;
    pauses = [];
    await assert.rejects(
      () => withRetryTimers(() => driver.withValue(secret, async (value) => value), pauses),
      (error) =>
        error instanceof SecretBackendUnavailableError &&
        error.message === "The Kubernetes Secret read failed.",
      String(failure),
    );
    assert.equal(client.reads - reads, 6, String(failure));
    assert.deepEqual(pauses, READ_RETRY_PAUSES_MS, String(failure));
  }
});

test("kubernetes-secret-driver sends a failed write once, even when a read would retry", async () => {
  const writes: readonly [
    action: string,
    method: keyof FakeSecretCoreV1Api["calls"],
    write: (driver: KubernetesSecretDriver, secret: PrivateSecretRef) => Promise<unknown>,
  ][] = [
    ["create", "createNamespacedSecret", (driver, secret) => driver.create(secret, "new-value")],
    ["update", "replaceNamespacedSecret", (driver, secret) => driver.update(secret, "new-value")],
    ["delete", "deleteNamespacedSecret", (driver, secret) => driver.delete(secret)],
  ];
  for (const failure of ["dropped", 429, 503]) {
    for (const [action, method, write] of writes) {
      const { client, driver, secret } = await storedSecret();
      const target = action === "create" ? { ...secret, id: randomUUID() } : secret;
      const before = client.calls[method];
      client.failureCodes[method].push(failure);
      const pauses: number[] = [];
      await assert.rejects(
        () => withRetryTimers(() => write(driver, target), pauses),
        (error) =>
          error instanceof SecretBackendUnavailableError &&
          error.message === `The Kubernetes Secret ${action} failed.`,
        `${method} ${failure}`,
      );
      assert.equal(client.calls[method] - before, 1, `${method} ${failure}`);
      assert.deepEqual(pauses, [], `${method} ${failure}`);
    }
  }
});
test("kubernetes-secret-driver sends no create and reads nothing back with less than the minimum send budget left", async (t) => {
  const clock = frozenClock(t);
  const { client, createFresh } = storage();
  client.readSecretFailureCodes.push(403);
  await assert.rejects(
    withMutationDeadline(clock.now + MINIMUM_SEND_BUDGET_MS - 1, createFresh),
    (error) =>
      error instanceof SecretBackendUnavailableError &&
      error.message === "The Kubernetes Secret create was not sent: the request ran out of time.",
  );
  assert.equal(client.calls.createNamespacedSecret, 0);
  assert.equal(client.reads, 0);
  assert.equal(client.secrets.size, 0);
});

test("kubernetes-secret-driver ends a retry pause at once when the owner cancels", async () => {
  const { client, driver, secret } = await storedSecret();
  const owner = new AbortController();
  const reads = client.reads;
  client.readSecretFailureCodes.push("dropped", "dropped");

  // The mocked clock never moves: only the owner's abort can end the 100 ms pause.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const result = withComputeAbortSignal(owner.signal, () =>
      driver.withValue(secret, async (value) => value),
    );
    const state = settlement(result);
    await nextTurns(20, () => state.settled);
    assert.equal(state.settled, false, "the dropped read waits in its retry pause");
    assert.equal(client.reads - reads, 1);

    owner.abort();
    await nextTurns(20, () => state.settled);
    assert.equal(state.settled, true, "the owner's abort ends the pause");
    await assert.rejects(
      result,
      (error) =>
        error instanceof SecretBackendUnavailableError &&
        error.message === "The Kubernetes Secret read was cancelled.",
    );
    assert.equal(client.reads - reads, 1, "no read after the cancellation");
  } finally {
    // Settles the read even when an assertion above failed first.
    owner.abort();
    mock.timers.reset();
  }
});

test("kubernetes-secret-driver reports a read the owner cancels in flight as cancelled", async () => {
  const { client, driver, secret } = await storedSecret();
  const owner = new AbortController();
  const reads = client.reads;
  // The read waits for its abort signal, then rejects with the abort reason.
  client.readSecretStalls = true;
  const result = withComputeAbortSignal(owner.signal, () =>
    driver.withValue(secret, async (value) => value),
  );
  try {
    await untilSent(() => client.reads > reads, "the read");
    owner.abort(new Error("claim lost"));
    await assert.rejects(
      result,
      (error) =>
        error instanceof SecretBackendUnavailableError &&
        error.message === "The Kubernetes Secret read was cancelled.",
    );
    assert.equal(client.reads - reads, 1, "no read after the cancellation");
  } finally {
    // Settles the read even when an assertion above failed first.
    owner.abort(new Error("claim lost"));
    await result.catch(() => {});
  }
});
