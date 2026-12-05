# Namespace Driver lifecycle

A selected registration can expose `namespaceLifecycleHooks.ensureNamespace` and
optional `deleteNamespace`. Single-capability Drivers can expose the same hooks.
Installed packages put them on `DriverRegistration`, not capability views.
Invalid hooks stop selection. A multi-capability registration participates once;
unselected registrations do not run.

OpenClaw Control Plane (OCC) first asks Compute to ensure infrastructure, then invokes participants in
registration-ID order. Context contains an immutable logical Namespace and the
operation's `AbortSignal`. Each result names that exact Namespace and reports
`namespaceReady` or `namespaceDeleted`, with optional `retryable` or `permanent`
failure. A failure may include a sanitized operator reason of at most 256
printable characters. Pending or failed setup blocks readiness and later participants. Retries
start from Compute; completed effects must be safe to repeat. OCC performs no
automatic compensation. A lost claim stops further hooks and state commits.

For deletion, Compute checks eligibility before any participant effects. OCC
then runs deletion hooks in reverse order before Compute teardown. Incomplete
cleanup blocks deletion. Compute implementations used with cleanup participants
must implement `checkNamespaceDeletion`. OCC skips participant cleanup in two
cases. Compute may confirm that an external backing namespace was never claimed
by returning `skipParticipantCleanup: true`; OCC then runs only Compute teardown,
which retains that backing namespace and touches only Compute-owned resources.
OCC also skips participant cleanup for a Namespace it owns whose participants
never ran because the Compute ensure never completed. Nothing was provisioned
there, and Compute deletes that backing namespace wholesale. A Namespace whose
participants ran keeps participant cleanup even when it never reached `ready`.
A deletion failure may carry a sanitized reason like a setup failure. Hooks cannot grant IAM permissions or
change resource state. The worker retains original-actor authorization and
records sanitized participant outcomes and the skip source with its lifecycle evidence.

## Remember the cleanup owner

A participant with a deletion hook can supply `cleanupIdentity(context)`.
Return a stable, nonempty string that identifies the store and placement.
This lookup must have no side effects. Exclude credentials and settings that
can rotate in place. For a permanent refusal, return `failure: "permanent"`
and a sanitized `reason`. OCC retries a failed lookup that throws.

Before participants run, OCC saves a private fingerprint of their registration
IDs and declared identities. If an owner is missing, its identity changes or
Compute loses its claim, cleanup stays pending. Restore the original selection
and placement before retrying. Neither cleanup exception above can release a
Namespace with an outstanding recorded owner.

For example, an OpenShell Workspace can outlive its last Source. With OpenShell
TokenService, OCC checks the Gateway store ID even then. A Sandbox-only Backend
can start its Gateway during setup, so OCC records the endpoint instead. That
check cannot detect a different store behind the same endpoint.

The comparison requires a fingerprint recorded during setup. Migration 0124
cannot reconstruct one for an existing Workspace. Keep the original Sandbox,
store and placement until [Workspace cleanup](../credential-sources/openshell.md#workspace-cleanup)
finishes, even if the Namespace was already deleting when you upgraded.

## Interrupted Credential Client registration

A TokenService with external object identities supplies `prepareClientSecret`
and `recoverClientSecret` together. The former identifies the store before OCC
reserves the Client. Registration writes to that store and returns a private
receipt. A Driver with a stable address derived from the Client can omit both
methods and the receipt. The bundled OCC Driver uses the stable address. The
[OpenShell Driver](../credential-sources/openshell.md) pins the original
Workspace and Secret IDs for confidential OAuth Clients and GitHub App Clients
registered in a Namespace.

Throw `ClientRegistrationRefusedError` from `registerClientSecret` only when
the Driver knows no write could start. For example, a required Workspace read
may fail before dispatch, or the store may conclusively refuse the write. OCC
can then release the reservation. Once a write is possible, treat timeouts,
transport failures and ambiguous responses as ordinary errors so recovery
retains the reservation.

For an unreferenced, unpublished reservation with a saved store, Namespace
deletion can take over recovery. In `teardown` mode, remove only a verified
orphan. Report a conflict if ownership differs. Return `pending` only if
participant cleanup can safely proceed despite an outstanding write. In
`confirm` mode, verify that the original store is gone and no write can
recreate the secret. Even if OCC skips participant cleanup, this confirmation
must succeed before Compute teardown. See
[registration recovery](../connection-templates.md#recover-an-interrupted-client-registration).

If the Driver finds an orphan in ordinary cleanup or teardown, return
`{ observedRef }` before deleting it. OCC commits this identity on the hidden
Client and calls recovery again with `backendRef`. Delete only the matching
object. After a lost delete response, confirmed absence of that object can
settle ordinary cleanup. Teardown still requires confirmation for the store.

## Sandbox context

Composition adapts Sandbox setup and cleanup using
`ComputeDriver.resolveSandboxNamespaceContext`. This read-only resolver supplies
the selected runtime client and backing namespace; logical `default` does not
select Kubernetes' `default`. No provider dispatch occurs inside Compute.
See the [worker flow](../../flows/controller-worker.md).
