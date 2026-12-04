import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentAuditPage } from "../../../packages/contracts/src/index.ts";

import { checkLinkedChat, type allowAgentAuditRead } from "./agents.ts";
import { log, minute, waitFor } from "./process.ts";
import {
  apiProcess,
  kubectl,
  podList,
  queryAudit,
  waitForLocalApi,
  wireField,
  type LocalSetup,
  type SmokeAgent,
  type SmokeStack,
} from "./setup.ts";

const claim = "openclaw-runtime-evidence";
const publisher = "openclaw-runtime-evidence-publisher";

async function kube(stack: LocalSetup, args: string[], manifest?: unknown) {
  const result = await kubectl(
    stack,
    ["-n", stack.state.platformNamespace, ...args],
    manifest === undefined ? {} : { input: JSON.stringify(manifest) },
  );
  return result.stdout.trim();
}

export async function createEvidenceClaim(stack: LocalSetup) {
  await kube(stack, ["create", "-f", "-"], {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: claim },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: "local-path",
      resources: { requests: { storage: "1Gi" } },
    },
  });
  return claim;
}

type Named = { name: string };
type Template = {
  metadata: { labels: Record<string, string> };
  spec: {
    containers: [{ command: string[]; args?: string[]; env: Named[]; volumeMounts: Named[] }];
    volumes: Named[];
  };
};

// Use the installed template for both operator commands. The two disposable
// file checks need only the volume, with no credentials or network allowance.
async function runPod(stack: SmokeStack, args: string[], fileCheck = false) {
  const result: unknown = JSON.parse(
    await kube(stack, ["get", "podtemplate", publisher, "-o", "json"]),
  );
  const { metadata, spec } = wireField(result, "template") as Template;
  const [container] = spec.containers;
  if (fileCheck) {
    metadata.labels["app.kubernetes.io/component"] = "runtime-evidence-file-check";
    container.command = ["sh", "-ec"];
    container.env = container.env.filter(
      ({ name }) => name === "OCC_LOCAL_RUNTIME_EVIDENCE_DIRECTORY",
    );
    container.volumeMounts = container.volumeMounts.filter(
      ({ name }) => name === "runtime-evidence",
    );
    spec.volumes = spec.volumes.filter(({ name }) => name === "runtime-evidence");
  }
  container.args = args;
  const name = `evidence-${randomUUID()}`;
  await kube(stack, ["create", "-f", "-"], {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, labels: metadata.labels },
    spec,
  });
  const phase = await waitFor(
    "runtime evidence Pod to finish",
    async () => {
      const state = await kube(stack, ["get", "pod", name, "-o", "jsonpath={.status.phase}"]);
      return { done: state === "Succeeded" || state === "Failed", state, value: state };
    },
    3 * minute,
  );
  if (phase !== "Succeeded") {
    throw new Error(`Runtime evidence Pod ${name} failed. Inspect its status before cleanup.`);
  }
  const output = await kube(stack, ["logs", name]);
  await kube(stack, ["delete", "pod", name, "--wait=true"]);
  return output;
}

async function moveSegment(stack: SmokeStack, digest: string, restore: boolean) {
  assert.match(digest, /^[a-f0-9]{64}$/u);
  const file = `${digest}.parquet`;
  const hidden = `.${file}.removed`;
  const output = await runPod(
    stack,
    [
      `cd "$OCC_LOCAL_RUNTIME_EVIDENCE_DIRECTORY"
     test -f "$1" && test ! -e "$2" || exit 1
     sum=$(sha256sum "$1")
     test "\${sum%% *}" = "$3"
     mv -- "$1" "$2"
     printf '%s' "$3"`,
      "move-segment",
      ...(restore ? [hidden, file] : [file, hidden]),
      digest,
    ],
    true,
  );
  assert.equal(output, digest);
}

async function volumeIdentity(stack: SmokeStack, name: string) {
  const volume = await kube(stack, [
    "get",
    "pvc",
    name,
    "-o",
    "jsonpath={.metadata.uid}/{.spec.volumeName}",
  ]);
  assert.match(volume, /^[^/]+\/[^/]+$/u);
  return volume;
}

async function readyPostgres(stack: SmokeStack, previousUid?: string) {
  const identity = await waitFor(
    "a ready postgres-0 Pod",
    async () => {
      // The list can be empty while the StatefulSet replaces its Pod.
      const [pod] = podList(
        await kube(stack, [
          "get",
          "pods",
          "--field-selector=metadata.name=postgres-0",
          "-o",
          "json",
        ]),
      );
      if (
        !pod ||
        pod.metadata.uid === previousUid ||
        pod.metadata.deletionTimestamp ||
        !pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True")
      ) {
        return { done: false, state: pod?.status?.phase ?? "absent" };
      }
      const owner = pod.metadata.ownerReferences?.find(
        (ref) => ref.controller && ref.kind === "StatefulSet" && ref.name === "postgres",
      );
      assert.ok(
        owner?.uid && pod.metadata.uid && pod.status.podIP,
        "missing PostgreSQL Pod identity",
      );
      assert.ok(
        pod.spec?.volumes?.some(
          (v) => v.name === "data" && v.persistentVolumeClaim?.claimName === "postgres-data",
        ),
        "postgres-0 must use Local Setup's database claim",
      );
      return {
        done: true,
        value: { uid: pod.metadata.uid, ip: pod.status.podIP, owner: owner.uid },
      };
    },
    4 * minute,
  );
  assert.ok(identity);
  return identity;
}

async function replacePostgres(stack: SmokeStack) {
  const before = await readyPostgres(stack);
  const volume = await volumeIdentity(stack, "postgres-data");
  const savedCidr = () =>
    kube(stack, [
      "get",
      "networkpolicy",
      publisher,
      "-o",
      "jsonpath={.spec.egress[*].to[*].ipBlock.cidr}",
    ]);
  const cidr = await savedCidr();
  assert.equal(
    cidr,
    `${before.ip}/32`,
    "publisher policy must pin the original PostgreSQL address",
  );
  // Delete only the observed Pod. Its StatefulSet restores it on the same PVC.
  await kube(
    stack,
    [
      "delete",
      `--raw=/api/v1/namespaces/${stack.state.platformNamespace}/pods/postgres-0`,
      "-f",
      "-",
    ],
    {
      apiVersion: "v1",
      kind: "DeleteOptions",
      preconditions: { uid: before.uid },
    },
  );
  const after = await readyPostgres(stack, before.uid);
  assert.equal(after.owner, before.owner, "PostgreSQL StatefulSet changed");
  assert.equal(await volumeIdentity(stack, "postgres-data"), volume, "PostgreSQL storage changed");
  assert.equal(await savedCidr(), cidr, "publisher policy changed during PostgreSQL replacement");
  assert.notEqual(
    after.ip,
    before.ip,
    "replacement PostgreSQL Pod did not move outside the saved /32",
  );
  await waitForLocalApi(stack);
  log(`PostgreSQL moved from ${cidr} to ${after.ip} on retained PVC/PV ${volume}`);
}

export async function proveLocalRuntimeEvidence(
  stack: SmokeStack,
  agent: SmokeAgent,
  revisionId: string,
  reader: Awaited<ReturnType<typeof allowAgentAuditRead>>,
) {
  // This reader already has both direct grants from the first incarnation.
  const first = await checkLinkedChat(stack, agent, revisionId, reader, "openclaw", {
    checkGrant: false,
  });
  const scope = { namespace: stack.namespaceId, agent: agent.id, actor: reader.principalId };
  async function read(suffix: string, expectedStatus: 200 | 503) {
    const response = await reader.readResponse(suffix);
    assert.equal(wireField(response, "status"), expectedStatus, `audit ${suffix}`);
    const envelope = wireField(response, "envelope");
    const request = wireField(wireField(envelope, "meta"), "requestId");
    assert.ok(typeof request === "string" && request.length > 0);
    const action = suffix.startsWith("?")
      ? "openclaw.audit.agent.read"
      : "openclaw.audit.agent.message.read";
    const count = await queryAudit(
      stack,
      { ...scope, request, action },
      `SELECT count(*) FROM occ.audit_events
      WHERE kind='access' AND outcome='success' AND action=:'action' AND namespace_id=:'namespace'
        AND resource_kind='agent' AND resource_id=:'agent' AND actor_id=:'actor'
        AND details->'__occAuditMetadata'->>'requestId'=:'request';`,
    );
    assert.equal(
      count,
      expectedStatus === 200 ? "1" : "0",
      "unexpected disclosure count for audit request",
    );
    if (expectedStatus === 503) {
      assert.equal(wireField(wireField(envelope, "error"), "code"), "DEPENDENCY_UNAVAILABLE");
      assert.ok(wireField(envelope, "data") === undefined, "failed audit read included data");
      assert.ok(
        !JSON.stringify(envelope).includes(first.text),
        "failed audit read exposed message content",
      );
    }
    return wireField(envelope, "data");
  }
  const baseline = (await read("?limit=100", 200)) as AgentAuditPage;
  const pagePath = `?limit=100&end=${encodeURIComponent(baseline.window.end)}`;
  const messagePath = `/${first.turn.id}/message`;
  const linked = await read(messagePath, 200);
  assert.ok(isDeepStrictEqual(wireField(linked, "event"), first.turn), "the earlier event changed");
  assert.ok(wireField(wireField(linked, "message"), "text") === first.text, "wrong earlier chat");
  const ids = baseline.events
    .filter(
      (event) =>
        event.event === "runtime_activity" &&
        event.details.agentRevisionId === revisionId &&
        "turnId" in event.details &&
        event.details.turnId === first.turn.details.turnId,
    )
    .map(({ id }) => id)
    .sort();
  assert.ok(
    ids.includes(first.turn.id) && ids.length >= 2,
    "the fixed page must include both selected turn events",
  );
  assert.ok(!ids.includes(first.second.turn.id), "the later turn must remain unbound");
  const sqlDigest = () =>
    queryAudit(
      stack,
      { ...scope, ids: JSON.stringify(ids), control: first.second.turn.id },
      `SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(e) ORDER BY e.id)::text,'UTF8')),'hex')
       FROM occ.audit_events e
       WHERE e.id IN (SELECT jsonb_array_elements_text(:'ids'::jsonb))
         AND e.namespace_id=:'namespace' AND e.resource_kind='agent' AND e.resource_id=:'agent' AND e.kind='runtime_activity'
       HAVING count(*)=jsonb_array_length(:'ids'::jsonb)
         AND NOT EXISTS (SELECT 1 FROM occ.runtime_evidence_bindings WHERE event_id=:'control');`,
    );
  const original = await sqlDigest();
  assert.match(original, /^[0-9a-f]{64}$/u);
  const installation = await queryAudit(stack, {}, "SELECT id FROM occ.installation;");
  assert.match(installation, /^ins_[a-f0-9-]+$/u);
  const batch = randomUUID();
  const receipt = { batchId: batch, publication: { retired: false, eventIds: ids } };
  log(`publishing batch=${batch} events=${ids.join(",")} before any file-backed reads`);
  assert.deepEqual(
    JSON.parse(
      await runPod(stack, ["publish", batch, installation, stack.namespaceId, agent.id, ...ids]),
    ),
    receipt,
  );
  assert.deepEqual(JSON.parse(await runPod(stack, ["status", batch])), receipt);
  const digest = await queryAudit(
    stack,
    { ...scope, batch },
    `SELECT segment_sha256 FROM occ.runtime_evidence_batches
    WHERE id=:'batch' AND namespace_id=:'namespace' AND agent_id=:'agent' AND NOT retired;`,
  );
  assert.match(digest, /^[a-f0-9]{64}$/u);
  async function checkReads(stage: string) {
    const page = (await read(pagePath, 200)) as AgentAuditPage;
    // The opaque cursor uses a fresh nonce on every response.
    assert.ok(
      isDeepStrictEqual(
        { ...page, nextCursor: page.nextCursor !== null },
        { ...baseline, nextCursor: baseline.nextCursor !== null },
      ),
      `${stage}: fixed audit page changed`,
    );
    assert.ok(
      isDeepStrictEqual(await read(messagePath, 200), linked),
      `${stage}: earlier linked message changed`,
    );
    log(
      `${stage}: timeline=200 linked=200 event=${first.turn.id} end=${baseline.window.end} segment=${digest}.parquet`,
    );
  }
  await checkReads("published");
  const volume = await volumeIdentity(stack, claim);
  const before = await apiProcess(stack);
  await kube(stack, ["rollout", "restart", "deployment/openclaw-enterprise-api"]);
  await kube(stack, ["rollout", "status", "deployment/openclaw-enterprise-api", "--timeout=4m"]);
  await waitForLocalApi(stack);
  const after = await apiProcess(stack);
  assert.notEqual(after.podUid, before.podUid);
  assert.equal(await volumeIdentity(stack, claim), volume);
  log(`reader restarted ${before.podUid} -> ${after.podUid} on retained PVC/PV ${volume}`);
  await checkReads("restarted");
  await moveSegment(stack, digest, false);
  try {
    assert.equal(await sqlDigest(), original, "the original SQL rows or unbound control changed");
    await read(pagePath, 503);
    await read(messagePath, 503);
    const control = await read(`/${first.second.turn.id}/message`, 200);
    assert.ok(
      isDeepStrictEqual(wireField(control, "event"), first.second.turn),
      "wrong SQL control event",
    );
    assert.ok(
      wireField(wireField(control, "message"), "text") === first.second.text,
      "wrong SQL control message",
    );
    log(
      `removed: unchanged SQL rows=${original} timeline=503 linked=503 unbound=200 event=${first.second.turn.id}`,
    );
  } finally {
    await moveSegment(stack, digest, true);
  }
  await checkReads("restored");
  await replacePostgres(stack);
  assert.deepEqual(JSON.parse(await runPod(stack, ["status", batch])), receipt);
  await checkReads("postgres-replaced");
  log(`local Parquet recovery verified batch=${batch} events=${ids.join(",")}`);
}
