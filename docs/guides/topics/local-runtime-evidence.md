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
Only the one-shot publisher needs write access. The API mounts the same claim
read-only. Both processes need the same file owner. Keep the claim and database
together through restarts. Delete them together when you remove the disposable
installation.

Publish only after every API reader understands bindings. Do not downgrade a reader
against this database after publication. Older readers would serve the retained SQL copy.

## Publish one batch

In the signed-in [Agent audit timeline](audit-log.md#read-an-agents-audit-events),
record a fixed window end, the page, and an earlier linked message. Select 1–256
committed OpenClaw or Codex runtime event IDs for that one active Agent. Choose
a fresh batch UUID and save it before starting. Each batch accepts at most 1 MiB
of serialized rows and produces one bounded Zstandard-compressed segment.

Use [the one-shot publisher Pod](../../testing/ci/first-agent-smoke.md#run-the-publisher-directly)
to instantiate the chart template with `kubectl` and `jq`. The template supplies the Node entry point, private mount
and migration database connection. Pass `publish`, the batch UUID, Installation,
Namespace, Agent and event IDs as arguments. Keep credentials out of the
command and logs.

The publisher verifies the file, checks the source rows again, and commits every
binding together. Success
returns the batch ID, the sorted event IDs and `retired: false`. If the command
loses its connection, run `status` for that batch before taking further action.
A null publication means the query saw no committed batch. Confirm the original
publisher has stopped before deciding to retry. A file alone never makes a
batch visible.

## Verify and recover

Restart the API with the same volume. With the same direct grants, read the fixed
window and open the earlier link again. Compare the events and exact message.
Cursors are opaque and may differ. [First Agent Smoke](../../testing/ci/first-agent-smoke.md)
also removes and restores the selected file in its own disposable installation.

If the API cannot read or verify a selected file, it withholds the response with
HTTP 503. Check the batch status, mount and file ownership. Restore the exact
verified bytes from your private backup. Disabling the mount, deleting a file or
retiring a batch cannot re-enable its retained SQL copy. Unpublished events stay
readable under the same authorization rules. There is no automatic publication,
eviction, transcript archive, or production storage qualification.
