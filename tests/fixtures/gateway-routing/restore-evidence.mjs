// This runs under the fixture worker's existing Job permissions. A new Job
// reads the claim on every launch, even when the original receipt still exists.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const readMarkers = `
  const {readFileSync}=require('node:fs');
  for(const marker of ['restore-started','restore-complete']){
    try {
      if(readFileSync('/claim/'+marker,'utf8')!==process.argv[1])process.exit(42);
    }catch(error){
      if(error.code==='ENOENT')process.exit(42);
      throw error;
    }
  }
`;

export async function checkClaimMarkers({ core, batch, namespace, claim, archive, image, signal }) {
  signal.throwIfAborted();
  assert.match(archive, /^[a-f0-9]{64}$/u);
  const name = "restore-check-" + randomUUID();
  const created = await batch.createNamespacedJob({
    namespace,
    body: {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name, namespace },
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: 60,
        ttlSecondsAfterFinished: 120,
        template: {
          metadata: { labels: { "test.openclaw.dev/restore-check": "true" } },
          spec: {
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            securityContext: {
              runAsNonRoot: true,
              runAsUser: 1000,
              runAsGroup: 1000,
              seccompProfile: { type: "RuntimeDefault" },
            },
            volumes: [
              { name: "claim", persistentVolumeClaim: { claimName: claim.name, readOnly: true } },
            ],
            containers: [
              {
                name: "markers",
                image,
                imagePullPolicy: "IfNotPresent",
                command: ["node", "-e", readMarkers, archive],
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                },
                resources: {
                  requests: { cpu: "25m", memory: "48Mi" },
                  limits: { cpu: "1", memory: "192Mi" },
                },
                volumeMounts: [{ name: "claim", mountPath: "/claim", readOnly: true }],
              },
            ],
          },
        },
      },
    },
  });
  const uid = created.metadata.uid;
  const pods = async () =>
    (
      await core.listNamespacedPod({
        namespace,
        labelSelector: "batch.kubernetes.io/controller-uid=" + uid,
      })
    ).items;
  try {
    const deadline = Date.now() + 75000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const items = await pods();
      assert.ok(items.length <= 1);
      const pod = items[0];
      const exit = pod?.status.containerStatuses?.find((c) => c.name === "markers")?.state
        .terminated;
      if (exit) {
        assert.ok(
          pod.metadata.ownerReferences.some((owner) => owner.controller && owner.uid === uid),
        );
        // Only the verifier's explicit refusal counts. Scheduling errors,
        // eviction and image failures must not pass the missing-marker test.
        if (exit.exitCode === 42) {
          return false;
        }
        assert.equal(exit.exitCode, 0);
        const current = await core.readNamespacedPersistentVolumeClaim({
          namespace,
          name: claim.name,
        });
        assert.equal(current.metadata.uid, claim.uid);
        assert.ok(!current.metadata.deletionTimestamp);
        return true;
      }
      await delay(500, undefined, { signal });
    }
    throw new Error("restore marker check timed out");
  } finally {
    await batch.deleteNamespacedJob({
      namespace,
      name,
      body: { propagationPolicy: "Foreground", preconditions: { uid } },
    });
    const deadline = Date.now() + 30000;
    while ((await pods()).length) {
      assert.ok(Date.now() < deadline, "restore marker Pod not removed");
      await delay(500);
    }
  }
}
