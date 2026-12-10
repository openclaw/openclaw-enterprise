import assert from "node:assert/strict";

const condition = (certificate, type, status) =>
  certificate.status?.conditions?.some((value) => value.type === type && value.status === status);
const spki = (certificate) => certificate.publicKey.export({ type: "spki", format: "der" });

// cert-manager v1.18.4's public Certificate API permits external consumers to
// set Issuing=True for manual reissuance. Keep the existing target Secret and
// use the status subresource instead of deleting key material or changing spec.
export async function renewQaCertificateInPlace({
  name,
  readCertificate,
  readSecretUid,
  patchStatus,
  readLeaf,
  servedCertificate,
  waitFor,
  verifyNativeAccess,
}) {
  const original = await readCertificate();
  assert.equal(original.metadata.name, name);
  assert.ok(original.metadata.uid && original.metadata.resourceVersion);
  assert.ok(Number.isSafeInteger(original.metadata.generation));
  assert.equal(original.spec.secretName, name);
  assert.equal(original.spec.privateKey?.rotationPolicy, "Always");
  assert.ok(condition(original, "Ready", "True"), "renewal requires a Ready Certificate");
  assert.ok(!condition(original, "Issuing", "True"), "issuance is already in progress");
  assert.ok(Number.isSafeInteger(original.status.revision) && original.status.revision > 0);
  const secretUid = (await readSecretUid()).trim();
  assert.ok(secretUid, "renewal requires an existing leaf Secret");
  const before = await readLeaf();
  assert.equal((await servedCertificate()).fingerprint256, before.fingerprint256);
  const assertSecretUnchanged = async () =>
    assert.equal((await readSecretUid()).trim(), secretUid, "renewal replaced the leaf Secret");
  await assertSecretUnchanged();
  const conditions = original.status.conditions.filter(({ type }) => type !== "Issuing");
  conditions.push({
    type: "Issuing",
    status: "True",
    observedGeneration: original.metadata.generation,
    lastTransitionTime: new Date().toISOString(),
    reason: "ManuallyTriggered",
    message: "Manual in-place certificate renewal qualification",
  });
  await patchStatus([
    { op: "test", path: "/metadata/uid", value: original.metadata.uid },
    { op: "test", path: "/metadata/resourceVersion", value: original.metadata.resourceVersion },
    { op: "test", path: "/spec", value: original.spec },
    { op: "test", path: "/status/conditions", value: original.status.conditions },
    { op: "replace", path: "/status/conditions", value: conditions },
  ]);
  const renewed = await waitFor("in-place private Gateway certificate renewal", async () => {
    await assertSecretUnchanged();
    const certificate = await readCertificate();
    assert.equal(certificate.metadata.uid, original.metadata.uid, "Certificate was replaced");
    assert.deepEqual(certificate.spec, original.spec, "Certificate spec changed during renewal");
    if (
      !condition(certificate, "Ready", "True") ||
      condition(certificate, "Issuing", "True") ||
      !Number.isSafeInteger(certificate.status.revision) ||
      certificate.status.revision <= original.status.revision
    ) {
      return undefined;
    }
    const leaf = await readLeaf();
    if (
      leaf.serialNumber === before.serialNumber ||
      spki(leaf).equals(spki(before)) ||
      (await servedCertificate()).fingerprint256 !== leaf.fingerprint256
    ) {
      return undefined;
    }
    return { leaf, revision: certificate.status.revision };
  });
  await verifyNativeAccess();
  await assertSecretUnchanged();
  return {
    ...renewed,
    secretUid,
    originalRevision: original.status.revision,
    originalSerial: before.serialNumber,
  };
}
