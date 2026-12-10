import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import test from "node:test";
import { renewQaCertificateInPlace } from "../helpers/qa-certificate-renewal.mjs";
import { withCertificateRecovery } from "../helpers/qa-certificate-reference.mjs";
import { runSelectedQaAgentScenarios } from "../helpers/qa-scenario-scheduling.mjs";

const first = new X509Certificate(rootCertificates[0]);
const second = rootCertificates
  .map((pem) => new X509Certificate(pem))
  .find(
    (cert) => cert.serialNumber !== first.serialNumber && !cert.publicKey.equals(first.publicKey),
  );
assert.ok(second);

function renewalFixture(change = () => {}) {
  const original = {
    metadata: { name: "leaf", uid: "certificate-uid", resourceVersion: "7", generation: 2 },
    spec: { secretName: "leaf", privateKey: { rotationPolicy: "Always" } },
    status: { revision: 1, conditions: [{ type: "Ready", status: "True" }] },
  };
  const state = {
    certificate: structuredClone(original),
    secretUid: "secret-uid",
    leaf: first,
    served: first,
    patches: [],
    nativeReads: 0,
    afterPatch: false,
  };
  change(state, "before");
  const run = () =>
    renewQaCertificateInPlace({
      name: "leaf",
      readCertificate: async () => structuredClone(state.certificate),
      readSecretUid: async () => state.secretUid,
      readLeaf: async () => state.leaf,
      servedCertificate: async () => state.served,
      async patchStatus(operations) {
        assert.deepEqual(operations.slice(0, 4), [
          { op: "test", path: "/metadata/uid", value: original.metadata.uid },
          {
            op: "test",
            path: "/metadata/resourceVersion",
            value: original.metadata.resourceVersion,
          },
          { op: "test", path: "/spec", value: original.spec },
          { op: "test", path: "/status/conditions", value: original.status.conditions },
        ]);
        assert.equal(operations.length, 5);
        const replacement = operations[4];
        assert.equal(replacement.op, "replace");
        assert.equal(replacement.path, "/status/conditions");
        assert.deepEqual(replacement.value.slice(0, -1), original.status.conditions);
        const issuing = replacement.value.at(-1);
        assert.equal(issuing.type, "Issuing");
        assert.equal(issuing.status, "True");
        assert.equal(issuing.observedGeneration, 2);
        assert.ok(Number.isFinite(Date.parse(issuing.lastTransitionTime)));
        state.patches.push(structuredClone(operations));
        state.afterPatch = true;
        state.certificate.status.revision = 2;
        state.leaf = second;
        state.served = second;
        change(state, "after");
      },
      async waitFor(description, check) {
        const result = await check();
        assert.ok(result, `${description} did not converge`);
        return result;
      },
      async verifyNativeAccess() {
        state.nativeReads++;
        change(state, "native");
      },
    });
  return { state, run };
}

export function registerQaCertificateRenewalCases() {
  test("private certificate waits for every independent Agent and its cleanup", async () => {
    const events = [];
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const selected = ["first", "second", "private-gateway-certificate"];
    const scenarios = selected.map((name, index) => [
      name,
      async () => {
        events.push(`start:${name}`);
        if (index < 2) {
          await gates[index].promise;
        }
        events.push(`cleanup:${name}`);
      },
    ]);
    const pending = runSelectedQaAgentScenarios({
      selected,
      scenarios,
      independent: (work) => work("workers"),
      run: (_parent, _name, work) => work(),
    });
    assert.deepEqual(events, ["start:first", "start:second"]);
    gates[0].resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!events.includes("start:private-gateway-certificate"));
    gates[1].resolve();
    await pending;
    assert.deepEqual(events.slice(-3), [
      "cleanup:second",
      "start:private-gateway-certificate",
      "cleanup:private-gateway-certificate",
    ]);
    for (const names of [[], ["first"], ["private-gateway-certificate"]]) {
      const ran = [];
      await runSelectedQaAgentScenarios({
        selected: names,
        scenarios,
        independent: (work) => work("workers"),
        run: async (_parent, name) => {
          ran.push(name);
        },
      });
      assert.deepEqual(ran, names);
    }
  });

  test("private certificate scheduling joins failures and propagates scenario cleanup errors", async () => {
    const gate = Promise.withResolvers();
    const failure = new Error("independent cleanup failed");
    let joined = false;
    const pending = runSelectedQaAgentScenarios({
      selected: ["first", "second", "private-gateway-certificate"],
      scenarios: [
        [
          "first",
          async () => {
            throw failure;
          },
        ],
        [
          "second",
          async () => {
            await gate.promise;
            joined = true;
          },
        ],
        ["private-gateway-certificate", async () => assert.fail("must not start")],
      ],
      independent: (work) => work("workers"),
      run: (_parent, _name, work) => work(),
    });
    const rejected = assert.rejects(pending, (error) => joined && error.errors[0] === failure);
    gate.resolve();
    await rejected;
    await assert.rejects(
      runSelectedQaAgentScenarios({
        selected: ["private-gateway-certificate"],
        scenarios: [
          [
            "private-gateway-certificate",
            async () => {
              throw failure;
            },
          ],
        ],
        independent: (work) => work("workers"),
        run: (_parent, _name, work) => work(),
      }),
      (error) => error === failure,
    );
  });

  test("private certificate renewal uses guarded status and retains its existing Secret", async () => {
    const f = renewalFixture();
    const result = await f.run();
    assert.equal(f.state.patches.length, 1);
    assert.equal(f.state.nativeReads, 1);
    assert.equal(result.secretUid, "secret-uid");
    assert.equal(result.originalRevision, 1);
    assert.equal(result.revision, 2);
    assert.equal(result.leaf, second);
  });

  test("private certificate renewal refuses absent or replaced ownership and incomplete evidence", async () => {
    const invalid = [
      [
        "missing Secret",
        (s, phase) => {
          if (phase === "before") {
            s.secretUid = "";
          }
        },
        /existing leaf Secret/,
      ],
      [
        "rotation disabled",
        (s, phase) => {
          if (phase === "before") {
            s.certificate.spec.privateKey.rotationPolicy = "Never";
          }
        },
        /Always/,
      ],
      [
        "already issuing",
        (s, phase) => {
          if (phase === "before") {
            s.certificate.status.conditions.push({ type: "Issuing", status: "True" });
          }
        },
        /already in progress/,
      ],
      [
        "replaced Secret",
        (s, phase) => {
          if (phase === "after") {
            s.secretUid = "replacement";
          }
        },
        /replaced the leaf Secret/,
      ],
      [
        "missing Secret after trigger",
        (s, phase) => {
          if (phase === "after") {
            s.secretUid = "";
          }
        },
        /replaced the leaf Secret/,
      ],
      [
        "replaced Certificate",
        (s, phase) => {
          if (phase === "after") {
            s.certificate.metadata.uid = "replacement";
          }
        },
        /Certificate was replaced/,
      ],
      [
        "changed spec",
        (s, phase) => {
          if (phase === "after") {
            s.certificate.spec.secretName = "other";
          }
        },
        /spec changed/,
      ],
      [
        "unchanged revision",
        (s, phase) => {
          if (phase === "after") {
            s.certificate.status.revision = 1;
          }
        },
        /did not converge/,
      ],
      [
        "missing revision",
        (s, phase) => {
          if (phase === "after") {
            delete s.certificate.status.revision;
          }
        },
        /did not converge/,
      ],
      [
        "unchanged serial",
        (s, phase) => {
          if (phase === "after") {
            s.leaf = {
              serialNumber: first.serialNumber,
              publicKey: second.publicKey,
              fingerprint256: second.fingerprint256,
            };
          }
        },
        /did not converge/,
      ],
      [
        "unchanged key",
        (s, phase) => {
          if (phase === "after") {
            s.leaf = {
              serialNumber: second.serialNumber,
              publicKey: first.publicKey,
              fingerprint256: second.fingerprint256,
            };
          }
        },
        /did not converge/,
      ],
      [
        "wrong served leaf",
        (s, phase) => {
          if (phase === "after") {
            s.served = first;
          }
        },
        /did not converge/,
      ],
      [
        "native refusal",
        (_s, phase) => {
          if (phase === "native") {
            throw new Error("native refused");
          }
        },
        /native refused/,
      ],
      [
        "replaced during native access",
        (s, phase) => {
          if (phase === "native") {
            s.secretUid = "replacement";
          }
        },
        /replaced the leaf Secret/,
      ],
    ];
    for (const [name, change, expected] of invalid) {
      const f = renewalFixture(change);
      await assert.rejects(f.run(), expected, name);
      assert.ok(f.state.patches.length <= 1, name);
    }
  });

  test("private certificate renewal retains primary and original-restoration failures", async () => {
    const primary = new Error("native access refused");
    const recovery = new Error("original served certificate was not restored");
    const f = renewalFixture((_state, phase) => {
      if (phase === "native") {
        throw primary;
      }
    });
    await assert.rejects(
      withCertificateRecovery(f.run, async () => {
        throw recovery;
      }),
      (error) =>
        error instanceof AggregateError &&
        error.errors[0] === primary &&
        error.errors[1] === recovery,
    );
  });
}
