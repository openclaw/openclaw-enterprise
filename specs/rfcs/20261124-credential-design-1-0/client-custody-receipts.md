---
rfc: index.md
---

# Remember which secret belongs to a Client

When an administrator registers a confidential OAuth Client or a GitHub App,
OpenClaw Control Plane (OCC) records which TokenService holds its secret or
signing key. Suppose OpenShell creates a Secret called `client-123`. If someone
replaces it under the same name, the Client must never use or delete the replacement.

This proposal lets TokenService return a **receipt** identifying the object it
created. For OpenShell, the receipt contains the immutable Workspace and Secret
IDs. Rotation changes the value in that Secret and preserves both IDs.

## Register the Client

1. **Reserve an ID.** OCC saves a fresh internal Client ID, owner, purpose and
   TokenService instance in PostgreSQL. For OpenShell, OCC also records the
   original Workspace ID or uses an existing durable mapping to it.
2. **Store the secret.** TokenService writes to that exact store. The OpenShell Driver uses
   a unique name derived from the registration and labels the Secret with its
   owner and full Client ID. For confidential OAuth, the
   [Client's allowed token URLs](../20261201-oauth-client-token-urls.md) specify
   where the secret may go. Public OAuth Clients skip secret registration.
3. **Publish the Client.** OCC saves the receipt, makes the Client visible and
   clears the cleanup reservation in one transaction.

Keep the shared Client Secret out of Agent requests. In OpenShell, each Source
has its own Provider for the account credential. OAuth consent also requires
support for storing the resulting grant.

## Use the registered secret

On every read, rotation and deletion, including retries, TokenService checks the
Client, owner, purpose, instance and saved object identity. If a required receipt
is missing or the identity differs, stop before reading or changing any material.
This rule still applies after a published Client leaves the catalog for deletion.

For OAuth, check the requested token URL before resolving the secret. For GitHub
Apps, enrollment and renewal open the signing key inside TokenService. Both paths
must enforce the same identity check before reading the key or attempting a mint.
Verify that a new key belongs to the App before registration or rotation. The
next mint uses the rotated key.

For delegated renewal, OCC must check that the name resolves to the saved ID
each time it configures the Provider. The Gateway must keep using that exact
Secret ID or refuse renewal.
OpenShell [saves the ID it resolves at configuration](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/provider.rs#L3939-L3984)
and [reads by ID at renewal](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/engine.rs#L232-L270).

## Who can write to an OpenShell Workspace?

Only the owning OpenClaw Enterprise Installation may manage a Namespace's
Workspace, Secrets, Providers and refresh configuration. Disable independent
writes by administrators and other controllers. The Gateway may perform configured renewals.
OCC must serialize conflicting operations across replicas, including outstanding
Gateway calls. Never reuse registration IDs or their derived names.

Exclusive ownership and serialization prevent replacement between an ID check
and a Gateway operation that takes a name. In this deployment, atomic checks
for [Providers](https://github.com/ai-openshell/openshell/issues/5931),
[Secrets](https://github.com/ai-openshell/openshell/issues/5961) and
[refresh references](https://github.com/ai-openshell/openshell/issues/5966) add
protection and can ship later. If the deployment cannot enforce these conditions,
disable affected operations until the runtime provides equivalent guarantees.

OpenShell stores OAuth Client secrets and GitHub App signing keys in the
Namespace's Workspace. A public OAuth Client has no secret, so an administrator
can register it for one Namespace or the Installation. See
[Client registration scopes](oauth-client-associations.md#secret-scope-and-custody).

## Recover an interrupted registration

OpenShell can create the Secret even if OCC fails to save the receipt. Reuse
the Worker's cleanup for failed registrations. The first attempt is due after
five minutes. A timeout alone cannot establish whether a write finished.

1. **Check the transaction.** Lock and reread the reservation. If publication
   committed, leave the Client alone. Only a failed registration that was
   **never published** qualifies for this recovery. Prevent later publication.
2. **Find the orphan.** Allow one create per reservation. Never reissue an
   uncertain create. Under exclusive ownership, a Secret in the original store
   and Workspace with the unique name and matching owner and Client labels
   identifies the result of that attempt. Delete only that object. Cleanup
   cannot read its value, adopt it or rotate it.
3. **Confirm removal.** If no Secret appears, an outstanding Gateway call
   could still create it. Wait for Gateway writes to finish or prevent them
   from committing, then check again. Retry while uncertain.
   Once absence is certain, release the reservation. The administrator can
   register again with a fresh internal ID.

Report stuck registrations, their Namespace and the reason in operator diagnostics.
An Installation administrator can restore access and retry. If ownership conflicts,
leave the object untouched and retain the reservation. The administrator must
coordinate with the authorized store operator to pause writers, verify the original
records and resolve the conflict before retrying. Enable registration only where
the Driver supports verifiable recovery.

## Delete a Namespace

An authorized deletion request also runs the same cleanup immediately. Today
even a hidden reservation counts as a Client and blocks deletion. Both the
request handler and teardown Worker must distinguish failed registrations from
live Clients and active registrations, which still block deletion.

Teardown can take over a failed registration even when the remote outcome is
uncertain. The Client must be unreferenced, never published and tied to the
original, exclusively owned Workspace. Keep all other deletion checks. Record
the handoff under lock to prevent publication and concurrent cleanup. Keep the
reservation across retries.

Retire dependent Providers, remove matching Secrets and then delete the original
Workspace. [OpenShell blocks deletion while Secrets remain](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/workspace.rs#L383-L425).
If deletion starts while a pending create is invisible, retry the scan. Allow
cleanup to inspect and remove owned objects in a terminating Workspace. A foreign
Secret still blocks deletion. Clear any remaining reservations and finish deletion
only after confirming removal of the original Workspace and its Secrets, with
no possible late writes. A timeout leaves teardown pending across restarts.

## Interface changes and simplifications

- The Driver identifies the store before the write. `registerClientSecret` uses
  that store and returns a private, nonsecret reference. Pass it to later
  Driver operations. Drivers that derive a stable address from Client identity
  can omit it.
- Extend the existing Client record and cleanup state to retain the reference,
  recovery context and whether the Client was ever published. Reuse the Worker.
- Keep the public API and permissions unchanged. Exclude receipts and secret
  material from public responses, diagnostics, logs and audit.

## Acceptance criteria

Exercise the real API, PostgreSQL and selected Driver. For OpenShell, use a real Gateway.

- Register, resolve at an allowed OAuth URL, rotate and delete. Reject an unlisted
  URL and a same-name replacement. Check redaction. Race rotation and deletion
  across replicas and verify that neither can act on a replacement.
- Enroll and renew a GitHub App Source across key rotation. Substitute a same-name
  key separately before enrollment and renewal. Verify zero replacement reads and
  mint attempts in both failures, including delegated renewal where supported.
- Lose the receipt after a successful write. Exercise background recovery and
  Namespace deletion independently. Cover delayed writes, restart during teardown,
  a terminating Workspace and retrying registration. Preserve a committed Client
  after a lost response. Verify that a foreign object blocks deletion without
  modification. The administrator sees the reason and can retry successfully
  once the owner resolves the conflict.
