import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

// Own only the private HTTPS listener's certificate reference. In particular,
// never edit a cert-manager-managed Secret to restore historical certificate bytes.
export function createCertificateReferenceOwner(original, { read, patch }) {
  assert.ok(original?.metadata?.uid && original.metadata.resourceVersion);
  const listeners = structuredClone(original.spec.listeners);
  const index = listeners.findIndex(({ name }) => name === "https");
  assert.ok(index >= 0 && listeners.filter(({ name }) => name === "https").length === 1);
  const refs = listeners[index].tls.certificateRefs;
  assert.equal(refs.length, 1);
  assert.equal(refs[0].group ?? "", "");
  assert.equal(refs[0].kind ?? "Secret", "Secret");
  assert.equal(refs[0].namespace ?? original.metadata.namespace, original.metadata.namespace);
  let selected;

  async function replace(expected, desired) {
    const current = await read();
    assert.equal(current.metadata.uid, original.metadata.uid, "private Gateway was replaced");
    assert.ok(current.metadata.resourceVersion);
    assert.deepEqual(current.spec.listeners, expected, "private Gateway listeners changed");
    await patch([
      { op: "test", path: "/metadata/uid", value: original.metadata.uid },
      { op: "test", path: "/metadata/resourceVersion", value: current.metadata.resourceVersion },
      { op: "test", path: "/spec/listeners", value: expected },
      {
        op: "replace",
        path: `/spec/listeners/${index}/tls/certificateRefs`,
        value: desired[index].tls.certificateRefs,
      },
    ]);
  }

  return Object.freeze({
    async select(rendered, secretName) {
      assert.equal(selected, undefined, "certificate selection already attempted");
      assert.notEqual(secretName, refs[0].name);
      assert.equal(rendered?.metadata?.name, original.metadata.name);
      assert.equal(rendered?.metadata?.namespace, original.metadata.namespace);
      const desired = structuredClone(listeners);
      desired[index].tls.certificateRefs[0].name = secretName;
      assert.deepEqual(
        rendered.spec.listeners,
        desired,
        "chart changed unrelated Gateway listeners",
      );
      // Record the exact desired state before sending: a lost response may still
      // have changed the server, and recovery must recognize that state.
      selected = desired;
      await replace(listeners, selected);
    },
    async restore() {
      const current = await read();
      assert.equal(current.metadata.uid, original.metadata.uid, "private Gateway was replaced");
      if (isDeepStrictEqual(current.spec.listeners, listeners)) {
        return;
      }
      assert.ok(selected, "private Gateway changed before certificate selection");
      assert.deepEqual(current.spec.listeners, selected, "private Gateway listeners changed");
      await replace(selected, listeners);
    },
  });
}

// A finally rejection must not erase the failure that caused recovery.
export async function withCertificateRecovery(operation, recover) {
  let failed = false;
  let primary;
  try {
    await operation();
  } catch (error) {
    failed = true;
    primary = error;
  }
  let recoveryFailed = false;
  let recoveryError;
  try {
    await recover();
  } catch (error) {
    recoveryFailed = true;
    recoveryError = error;
  }
  if (recoveryFailed) {
    if (failed) {
      throw new AggregateError(
        [primary, recoveryError],
        "certificate scenario and recovery failed",
        {
          cause: primary,
        },
      );
    }
    throw recoveryError;
  }
  if (failed) {
    throw primary;
  }
}
