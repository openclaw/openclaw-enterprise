---
rfc: index.md
---

# Read Credential Proxy rules from the Agent revision

Amend [Credential Design 1.0](index.md) and the [Worker contract](worker-credential-configuration.md#caller-and-contract).

## Decision

A revision records what the operator approved. It cannot tell a restarted Worker
whether the operator later withdrew a Plugin credential. The Worker must check
current authority before it configures the Sandbox. It should not send a second
copy of the approved rules.

## Interface changes

- **Revision.** Record each Source’s ID, type, TokenService instance and optional
  Connection Template version once in `credentialSources`. Model authentication
  refers to the Source by ID. Keep explicit Dedicated Codex startup instructions.
  For staged delivery, `credentialDeployment` identifies the Proxy registration,
  network policy and bindings. Each binding owns its `injectionPolicy.allowedRequests`.
  A direct consumer uses `sourceRef.id`. Remove `executionAdmission` and its versions.
- **Compute and Plugins.** Use `CredentialSource` instead of Gateway or Proxy Source
  variants. Remove the unused catalog argument to `validateHarnessAuth` and the
  unused `ComputeRevisionContext.credentialSources` list. The Worker checks Sources;
  Compute checks the revision’s actual delivery inputs at admission and before release.
  Pass `builtin_codex` to `resolveHarnessConfiguration` to distinguish OAuth from a static key.
- **[Credential Proxy](../../../docs/reference/drivers/credential-proxy.md).**
  Keep `deployProxy(context)` and optional `proxyRouting`. Reject routing the Sandbox
  cannot enforce. For `configureDeployment`, the Worker supplies the target, active
  binding IDs and scoped resolvers. Remove `sharedProviderRef` and parallel injection
  policies. The Worker verifies projections and adds trusted account metadata.
  `notifyCredentialUpdated` remains optional. Keep the [recorded Proxy](worker-credential-configuration.md#amendment-configure-credential-proxy-explicitly)
  through cleanup. Its `retireSource` must confirm that no delivery copies remain
  at the verified Namespace placement before TokenService deletes the Source.
  A replacement Proxy cannot confirm cleanup for the original owner.
- **Storage.** Drop obsolete Source ownership columns. Enforce the current binding
  shape and public-route overlap checks in PostgreSQL. Do not convert old credential
  revisions or keep a second reader. Incompatible credential revisions block the
  schema change.

No change to HTTP response shapes, IAM, Installation ceilings, policy editing or live application.

## Acceptance criteria

1. Reject missing required bindings, duplicate or unknown IDs, foreign owners
   and overlapping public grants. Preserve supported startup paths and prepared Git.
2. After withdrawal and restart, OpenShell can omit a binding only after detachment.
   Strands Box must reject an incomplete set before any credential read or material write.
3. Recheck authority before dispatch. A lost claim or replacement Sandbox must not
   receive a stale write. Keep failed retirement pending for retry.

See the [implementation plan](../../plans/20261124-credential-design-1-0.md) for verification.
