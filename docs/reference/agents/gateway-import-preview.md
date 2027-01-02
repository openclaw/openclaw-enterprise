# Gateway import preview

`POST /namespaces/:namespaceId/agents/import-preview` previews a verified backup
without creating an Agent. Send the raw gzip file with `Content-Type: application/gzip`
and no `Content-Encoding`. Set `x-occ-import-metadata` to unpadded base64url of
the UTF-8 JSON object `{name, model, sourceId}` (4,096 encoded characters maximum).
Use a destination `openai/MODEL` and a ready static OpenAI preset Source in that
Namespace. Confirm the destination before upload. Do not submit URLs, server paths
or JSON file contents. Send headers first with `Expect: 100-continue`. Only
`103 Early Hints` with `x-occ-import-ready: reserved` releases the archive
after OCC authorizes the target and Compute reserves protected staging. A plain
100, an unrelated hint or a transport timeout is not approval. A proxy must
forward this informational response without buffering the request; otherwise
a compatible client must time out without sending the archive. Use the controller
HTTP listener for this POST. The embedded `createControllerApp().fetch()` adapter
cannot deliver the 103 and refuses the upload without reading the backup.

This gzip POST defaults to 64 MiB of compressed bytes. An explicit
[`ControllerAppOptions.maxBodyBytes`](../settings/programmatic.md) replaces the
route default. Compute can further reduce the upload limit for a reservation.
Other routes keep their own limits.

A `201` contains `data.previewId`, the owner and target, expiry, image, archive
and inventory digests, redacted decisions, and private file metadata with opaque
option IDs. File contents are never returned. Treat the entire response as
private. Fetch the same unused preview with
`GET /namespaces/:namespaceId/agents/import-preview/:previewId`. Both operations
require Namespace Agent and Configuration create grants and exact Source operate
access. GET cannot renew expiry or replace a Source. A caller without the
Source grant cannot discover the Source's provider preset or staging status.
An authorized caller that names a missing Source receives `404 NOT_FOUND`,
without a reserved hint.

Review `sourceReview` before Apply. Version 1 contains a SHA-256 commitment,
a count of excluded session metadata fields, and excluded row counts by store.
Agent and shared counts are required. An absent optional store has no count;
zero means it was present with no excluded rows. Neither table names nor source
values belong in the response. Apply names the original preview; it does not
accept replacement counts or a review digest. If the selected Sandbox registration changes, even with the same Driver ID and implementation,
obtain a new preview and submit it with a new request ID. The same rule applies to a
changed Compute identity or Source binding and to unused previews that predate the
registration pin. OCC does not return the registration configuration in the report. An exact
replay of a committed request returns its existing job without reopening the
preview.

Before upload, OCC requires durable preview storage. Use PostgreSQL, not in-memory
state. The selected Compute Driver must support Gateway managed mode because
Apply enables it for the new Agent. OCC also checks
[protected Compute staging](../drivers/compute.md#property-import-preview),
worker-capable Sandbox support with a verifiable Installation registration, transactional Namespace policy, workspace
selection, receipt verification and Configuration recovery. If the destination
lacks a required capability, ask the Installation operator to verify support.
If the preview expired, create a new preview before Apply. On a verified version mismatch, select an image
matching the source OpenClaw package or upgrade a separate source copy and
create a new verified backup.

## Compute staging and restore

`ComputeRevisionContext.initialState` identifies a Gateway restore by its restore ID,
Namespace, Agent, archive digest, Gateway image digest and workspace manifest digest.
It contains no archive, workspace files or grant. The bundled Drivers refuse this
input. Kubernetes Compute has no staging provider that guarantees encryption, a
hard storage limit and key destruction for each import. Ordinary preparation omits it.

Before reading a backup, `importPreview.reserve` must verify placement, the
digest-pinned image, protected storage capacity and Sandbox readiness. Compute
records cleanup responsibility **before** creating any private resource. It owns
expiry and retries through restart until all writers, temporary copies and keys
are gone. A failed cleanup must leave an auditable outstanding obligation.

`stage` consumes one byte stream within the reservation's quota and calls OCC
to reauthorize protected processing. Return verified digests, the omission
summary, allowed preferences, fixed report decisions and private file options.
Keep the source evidence in protected custody. `read` must
verify the original actor, Installation, Namespace, Source binding, target,
deadlines and digests without renewing them. `discard` uses the original owner
tuple even if a reservation reply was lost. If the final preview save may have
committed, OCC reports an unknown outcome; do not retry automatically. Compute
retains staging for its original lifetime. Losing the HTTP response after commit
does not delete it. See the [HTTP flow](../../flows/gateway-import-preview.md).

`selectInitialStateWorkspace` validates the complete choice list against an owner-scoped
preview in protected storage. It returns a digest, not files or permission to start.
`verifyInitialStateReceipts` reads the Gateway and reserved Sandbox receipts for the
same revision and current storage identities. It cannot write a missing receipt. The
worker uses it before activation; Compute must also verify both receipts before it creates
the first Gateway workload. A successful deployment alone does not release the Agent's
restore hold. On repair after release, `initialState.verifyOnly` forbids reading staging or
initializing replacement stores. Later revisions do not receive the import reference.

The inventory digest is the lowercase SHA-256 of its UTF-8 canonical JSON:
sort object keys recursively and preserve array order. Each file records a
relative path, byte size, SHA-256 and options. Each option names an opaque ID,
an action (`omit`, `copy` or `activate`) and a destination when applicable.
The archive digest covers the original compressed bytes, not this metadata.

A refusal uses the ordinary OCC error envelope. A Compute refusal has a fixed
reason at `error.details[path=/importPreview].message`. On `version_mismatch`,
`/sourceVersion` and `/targetVersion` identify validated OpenClaw package
versions. Never treat staging references, inventory, or option IDs as grants.
