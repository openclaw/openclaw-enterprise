# Read selected runtime events from local Parquet

Use a disposable single-node k3d installation to verify that an investigator can
read the same Agent timeline and open the same earlier message from a published
event. The Gateway still supplies the message. The publisher copies only the
runtime metadata permitted on the timeline. PostgreSQL keeps the original rows,
selects the page or link, and records each disclosure. Publication saves no SQL
space and does not change the write rate.

## Prepare the private volume

Enable Control Plane audit and set `controlPlaneAudit.localRuntimeEvidenceClaim`
to an operator-managed, private ReadWriteOnce claim in the release Namespace.
See [chart settings](../../reference/settings/production.md). The setting is empty
by default. Use a local filesystem that supports hard links and directory sync.
Only the one-shot publisher needs write access. The API mounts the claim
read-only. The chart sets `OCC_LOCAL_RUNTIME_EVIDENCE_DIRECTORY` to
`/var/lib/openclaw/runtime-evidence` for both processes. Both run as UID 1000
and need the same file owner. Keep the claim and database together through restarts.
Delete them together when you remove the disposable installation.

Publish only after every API reader understands bindings. Do not downgrade a reader
against this database after publication. Older readers would serve the retained SQL copy.

## Publish one batch

In the signed-in [Agent audit timeline](audit-log.md#read-an-agents-audit-events),
record a fixed window end, the page, and an earlier linked message. Select 1–256
committed OpenClaw or Codex runtime event IDs for that one active Agent. Choose
a fresh lowercase batch UUID and save it before starting. Each batch accepts
at most 1 MiB of serialized rows and produces one Zstandard-compressed segment.

Only operators trusted with the migration credential and write access to the
volume should start the publisher. The chart supplies both through a Pod
template. Keep credentials out of commands and logs.

Point `kubectl` at the disposable cluster. In Bash, set `NS` to the release
namespace, `BATCH` to the saved UUID and the ID variables to the selected
resources. For multiple events, append each additional event ID as a separate
argument. The function uses `jq` to set the arguments and `kubectl` to create the Pod.

```bash
evidence_pod() {
  kubectl -n "$NS" get podtemplate openclaw-runtime-evidence-publisher -o json |
    jq --args '.template | {apiVersion:"v1",kind:"Pod",metadata:{generateName:"evidence-",labels:.metadata.labels},spec}
      | .spec.containers[0].args = $ARGS.positional' -- "$@" |
    kubectl -n "$NS" create -f -
}
evidence_pod publish "$BATCH" "$INSTALLATION_ID" "$NAMESPACE_ID" "$AGENT_ID" "$EVENT_ID"
```

Check the Pod phase and logs. The publisher verifies the file, checks the
source rows again and commits all bindings together. On success, the logs
show the batch ID, sorted event IDs and `retired: false`.

If the result is uncertain, run `evidence_pod status "$BATCH"` and inspect
the new Pod's logs. A null publication means the query saw no committed
batch. Confirm the original publisher has stopped before deciding to retry.
A file alone never makes a batch visible. Save the results, delete completed
operator Pods and keep the volume claim.

## Verify and recover

Restart the API with the same volume. With the same direct grants, read the fixed
window and open the earlier link again. Compare the events and exact message.
Cursors are opaque and may differ. [First Agent Smoke](../../testing/ci/first-agent-smoke.md)
also removes and restores the selected file in its own disposable installation.

An unpublished event can depend on a published event outside the page or time
window. For a unique HTTP chat match, OCC verifies every matching published
turn start or completion. For a classifier reason, OCC checks the verdict before
listing the link or contacting the Gateway. It checks the binding again before
returning the reason.

OCC returns HTTP 503 if a required file is unavailable or invalid. Check the
batch status, mount and file ownership. Restore the exact verified bytes from
your private backup. Disabling the mount, deleting a file or retiring a batch
cannot re-enable its retained SQL copy.

OCC also returns HTTP 503 if a read needs more than 100 distinct published events
in addition to the requested link or page and its pagination lookahead. A smaller
page can help if several entries need different events. This limit excludes
unpublished events. There is no automatic publication, eviction, transcript
archive or production storage qualification.
