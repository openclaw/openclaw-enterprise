---
status: Proposed
implementation_status: Not implemented
author: eranco74
---

# Proposal: Namespace-owned sandbox runtime profiles

- **ID:** RFC-20261115-namespace-sandbox-runtime-profiles
- **Created:** 2026-11-15
- **Last updated:** 2026-12-01
- **RFC PR:** [#6177](https://github.com/openclaw/openclaw-enterprise/pull/6177)
- **Implementation plan:** Not started
- **Related:** [RFC-0011](0011-coordinated-image-upgrade.md),
  [RFC-0030](0030-agent-harness-overrides.md),
  [runtime image recipe](../../deploy/runtime/README.md),
  [Kubernetes Compute](../../docs/reference/drivers/kubernetes-compute.md),
  [OpenShell image-volume request](https://github.com/NVIDIA/OpenShell/issues/5463)

<a id="problem-and-decision"></a>

## Summary

Add Namespace-owned sandbox runtime profiles. A profile selects an immutable
image digest for a dedicated Agent Harness. An Installation administrator must
approve its exact generation, digest, runtime release, and platform before a team
can deploy it.

The Installation Agent image remains the default. OCE continues to own the Gateway
image, Sandbox Driver, workload command, containment policy, credentials, and
network admission. Teams can manage their toolchain images without gaining
authority to approve executable code for the Installation.

## Motivation

Teams need the same CLIs, validation tools, and language versions in their Agent
Harness as they use locally and in continuous integration. Examples include
Jira CLI, `gh`, `kubectl`, `pytest`, Go 1.26, and Python 3.13.

Today Kubernetes Compute reads digest-pinned `images.agent` and `images.gateway`
from Installation configuration. `HarnessWorkloadRequirements.image` carries
the Agent image into OpenShell. Agent Configuration and revisions have no team
image selection.

An Installation-wide image couples team dependency changes. An unrestricted
Agent image field would let Namespace users replace runtime code. Approval keeps
that trust decision with Installation administrators.

<a id="scope"></a>

## Goals

- Let Namespaces use different toolchains in one Installation.
- Let teams manage profiles while Installation administrators approve executable
  image digests.
- Save each selection in the Agent revision so profile edits cannot change it.
- Preserve Sandbox filesystem, process, credential, and network enforcement.
- Report the profiles that require new approval before a runtime fleet upgrade.

## Non-goals

- Changing the controller or dedicated Gateway image per Namespace.
- Installing tools into a running Sandbox or granting network access because an
  image contains a CLI.
- Building a second signature, software bill of materials, or vulnerability
  policy engine in OCC.
- Supporting embedded OpenClaw in the initial implementation. Its Gateway and Harness
  share one image and need a separate trust and lifecycle decision.

<a id="design"></a>

## Proposal

### Namespace resource and Agent selection

Add `sandbox_runtime_profile` to the IAM resource-kind contract and add a
Namespace-owned `SandboxRuntimeProfile` resource. A team supplies these fields:

```json
{
  "name": "team-a-go-python",
  "image": "registry.example.com/team-a/oce-runtime@sha256:<digest>"
}
```

The image must be an OCI reference with an explicit SHA-256 digest. OCC owns the
profile generation and approval state, including the OCE release, runtime base,
and platform values associated with an approval.

Updating the digest advances the generation, and the new generation starts
unapproved. An earlier generation's approval remains available to revisions that
saved it until an administrator revokes that exact approval. The profile change
affects only future Agent revisions. Deletion returns a conflict while an Agent
draft selects the profile or an Agent's `activeRevisionId` points to a revision
that selected it. Historical revisions keep their saved snapshot after deletion.

An Agent has an optional `sandboxRuntimeProfileId`. Create and update validate
that the profile belongs to the same Namespace. An absent value uses the current
Installation Agent image. Native Agent Configuration remains an OpenClaw
document and gains no image field. The initial Console implementation selects an
existing profile and displays its ID and resolved digest. Profile management uses
the API or CLI. Approval uses an Installation-admin API or CLI.

### Exact-digest approval and revocation

Custom profiles are disabled by default. Installation configuration allows
exact registry repositories or prefixes ending in `/`; matching is literal
after registry and path normalization. Create, update, approval, and deployment
reject any repository outside the current allowlist.

An Installation administrator registers the target runtime publication receipt
before approval, including for a runtime-only upgrade on the same controller.
OCC validates the receipt's source SHA, matching publication run and attempt,
expected package names, and immutable controller and runtime digests. It stores
an Installation-owned runtime release identity made from the receipt hash,
source SHA, and runtime index digest. The operator selects it with Installation
`images.agent`; admission rejects a mismatch. The receipt is
administrator-reviewed provenance, not proof of image ancestry.

The administrator qualifies a team image outside OCC, then approves the exact
`(profile ID, generation, image digest, runtime release)` for one OS and
architecture. The approval records the runtime base digest, approver, time,
and external qualification evidence. Its platform must exist in both image
manifests. The administrator retains evidence connecting the base and resulting
digests and showing Harness readiness on that platform. The first delivery
allows one approved platform tuple per profile generation and runtime release;
an image index can contain other platforms, but deployment pins this tuple.

Approval is an explicit trust decision for executable code that runs with the
Harness's existing authority. Qualification must account for projected model or
repository credentials, mounted workspace data, workload identity, and admitted
network access. Cluster admission policy remains responsible for registry trust,
signatures, software bills of materials, and vulnerability requirements. Image
pull credentials remain in the existing operator-managed Kubernetes path;
profiles and OCC approval records contain none.

An administrator can revoke an approval. The transaction locks the approval,
marks it revoked, marks selected Agent revisions unavailable, and queues their
workloads for stop. The API returns `pending` after this database fence; new
session and HTTP request admissions refuse the approval. Proxies close existing
native WebSockets when they observe revocation, but messages may forward until
closure or Sandbox stop. Cleanup is `complete` only after routes and sockets
close, no matching creation remains in flight, and provider workloads are absent.
Failed observation or cleanup stays pending and retries. Stop can interrupt work.

Before queued or retried creation, the worker reloads the saved approval. Its
activation transaction locks that approval and checks it again. If activation
commits first, revocation includes the new revision in its stop; if revocation
commits first, activation fails. The worker finds a late provider creation by
revision identity and removes it. A profile update requires approval of its new
generation and digest.

### Authorization

The new `sandbox_runtime_profile` kind supports Namespace-scoped `create`,
`read`, `update`, and `delete` actions. Create checks the Namespace collection;
other operations check the exact profile. Agent create or update requires the
existing Agent permission and profile `read`. Deployment reauthorizes Agent
`deploy` and profile `read`.

Approval and revocation require `installation:administer` and read access to the
exact profile. Restrictions continue to override grants. Existing custom Roles
gain no permission automatically. A migration can add profile permissions only
to an unchanged built-in Administrator Role, following the existing Preset
upgrade precedent; operators must update customized or separately managed Roles.

### Revision admission and execution

Deployment resolves the profile once and requires a current, unrevoked approval
whose generation, image digest, and selected runtime release match. The Agent
revision saves the profile ID, generation, image digest, approval identity,
runtime release identity, trusted base digest, and approved platform tuple.
First-deployment intent carries the same snapshot. Profile edits do not alter it.
The saved approval is evidence, not continuing authority: the worker performs the
revocation checks above before creation and activation.
OCE never falls back to the Installation image after selection or admission
fails.

Kubernetes Compute requires a dedicated Harness and the OpenShell Kubernetes
Pod driver. It passes the saved platform tuple with existing placement to the
Sandbox Driver. A conflict fails before creation. OpenShell must apply both
`kubernetes.io/os` and `kubernetes.io/arch` through
`driver_config.pod.node_selector`; OCC refuses other providers until they can
enforce it. Compute passes the saved digest as the Sandbox Harness
image and a separate Installation image for native workspace preparation. The
Gateway and other supporting workloads keep their Installation images.

OCE and OpenShell provide the workload command, non-root identity, mounts,
read-only root filesystem, and Sandbox policy. Startup requires Harness
readiness and identity checks. Image-pull or readiness failure never triggers
fallback.

A custom image adds no grants, but its code can use Harness credentials,
workspace data, workload identity, and allowed network destinations. Approval
accepts that authority for one digest. Teams should put tools below
`/opt/devtools`, which the default Sandbox policy permits read-only, and
preserve the runtime UID, GID, OCE paths, `ENTRYPOINT`, and `CMD`;
administrators check these before approval.

OpenShell network grants use the resolved executable path. For
`python3.13 -m pytest`, the policy names the Python interpreter. Teams use
OpenShell denial evidence to write rules; approval grants no network access.

### Release, upgrade, and rollback lifecycle

This RFC extends the operator workflow in
[RFC-0011](0011-coordinated-image-upgrade.md). Before stopping writers,
`scripts/upgrade-production-images` checks the registered target runtime
release against the reviewed receipt and candidate Installation configuration.
Its read-only preflight reports profiles and selected Agent revisions that lack
target approval. It does not approve or build images.

A controller-only upgrade does not rewrite profiles or Agent revisions. Before
runtime upgrade, teams publish new digests and administrators approve the target
release. The upgrade records the prior revision IDs and expected Gateway and
Harness digests for each Agent. Dispatch and resume use these saved values, then
verify each container against its own expected image; a default Agent expects
the Installation image for both. The verifier also checks the resolved Pod image
ID for the selected platform.

Rollback selects the earlier Installation runtime release and uses an
administrator-only deploy-from-revision mode. It creates a new revision from
the prior revision's saved profile generation, digest, and configuration, after
ordinary deploy reauthorization and checks of the current approval, expected
active revision, and draft fingerprint captured at preflight. It refuses a
deleted profile, revoked approval, changed draft, or changed active revision.
It leaves the draft untouched and preserves storage, identities, and secrets.
The replacement can interrupt service.

## Interface changes

### APIs

Add Namespace profile create, read, update, and delete; Installation runtime
release registration and exact approval or revocation; and an administrator-only
Agent deploy-from-revision mode with an expected active revision. Approval returns
the exact approval; revocation returns its cleanup state. The implementation
plan will define routes and schemas.

### IAM

Add Namespace-scoped `sandbox_runtime_profile` actions. Agent selection and
deployment also require profile `read`; release registration, approval,
revocation, and rollback require `installation:administer`. Rollback also
requires Agent `deploy` and current authorization of saved references.

### Database entities

Store Installation runtime release identities, immutable profile generations,
exact approvals and revocations, and the Agent's profile selection. Save the
selected approval, release, image, and platform in each Agent revision and
first-deployment intent. Constrain one approved platform tuple per profile
generation and runtime release.

### Driver contracts

Add `workspacePreparationImage` and a selected OS/architecture tuple to
`HarnessWorkloadRequirements`, separate from its Harness `image`. The Sandbox
Driver must merge that tuple with existing placement on its provider-created
Pod or refuse provisioning. Other Driver contracts do not change.

## Acceptance Criteria

- **AC-1 — Namespace toolchain selection:** Given two Namespace members with
  profile and Agent permissions, two administrator-approved digest-pinned images,
  and a disposable enforcing Kubernetes/OpenShell environment, each member
  selects their Namespace profile and deploys through the ordinary Agent API.
  Each Harness reports only its selected Go or Python version and runs its
  validation command. Verify with an integration test that records the profile,
  digest, Pod image ID, command output, and Namespace for both Agents.
- **AC-2 — Approval and IAM boundaries:** Given an ordinary Namespace member and
  an Installation administrator, attempts to select a cross-Namespace profile,
  approve without `installation:administer`, deploy an unapproved or revoked
  generation, select a mismatched runtime release, or bypass a Restriction are
  denied without workload creation or fallback. Approval evidence identifies
  the Harness credentials, mounts,
  identity, and network authority inherited by the image. Verify with API
  integration cases and attributable audit records for each denial and for one
  successful exact-digest approval.
- **AC-3 — Immutable revision and revocation behavior:** Given a deployed Agent,
  updating its profile advances the generation and leaves the new generation
  unapproved. The earlier revision retains its saved digest and approval
  snapshot. Revocation blocks queued attempts and activation, and removes a
  provider creation that finishes late. After cleanup is complete, an existing
  native WebSocket cannot submit new work. Verify revision records,
  first-deployment intent, dispatched images, a failed send on the same socket
  after completion, cleanup state, and audit events in integration tests.
- **AC-4 — Platform and runtime failure:** Given a multi-platform image and one
  approved tuple, the provider-created Pod has both required node selectors
  and runs only on that platform. An unenforceable or conflicting selector,
  image-pull failure, and failed Harness readiness each fail without fallback.
  Native workspace preparation uses the Installation image while the Sandbox
  uses the approved digest. Verify with installed-runtime Pod, image, event,
  and readiness evidence.
- **AC-5 — Executable-specific network policy:** Given the selected OpenShell
  version and a profile containing a standalone binary, a symlink, and
  `python3.13 -m pytest`, denial evidence identifies the executable identity used
  for policy. A rule for that identity permits only the intended request; profile
  approval alone permits none. Verify with OpenShell policy events and successful
  and denied requests through the deployed Harness.
- **AC-6 — Upgrade and rollback:** With the controller digest unchanged, register
  a reviewed target receipt and preapprove generation 2. Preflight reports
  missing approvals without changing state. Upgrade a profiled and a default
  Agent, then restore generation 1 from saved revision evidence. Verify each
  Gateway and Harness against its own expected digest, including on resume;
  refuse revoked approval and draft or active-revision drift. Preserve PVCs,
  identities, secrets, and historical revisions. Use a disposable
  production-shaped run and its RFC-0011 evidence directory.

## Delivery and verification

A separate implementation plan must define the API, CLI, IAM and built-in-Role
migration, persistence, Console selection, audit events, Driver changes,
placement, approval workflow, and RFC-0011 preflight extension. It must map
integration and installed-runtime evidence to AC-1 through AC-6.

Final proof requires an enforcing disposable Kubernetes cluster, the selected
OpenShell version, real digest-pinned images, and the ordinary Agent deployment
path. Documentation, source inspection, fixtures, and mocked registries do not
prove installed-runtime outcomes.

## Simplifications

One approved platform tuple makes the current OpenShell Pod selector sufficient
for initial delivery. Existing Agent revision, Compute, Sandbox, and upgrade
owners retain their responsibilities. This proposal removes no existing
infrastructure.

<a id="rationale-and-alternatives"></a>

## Rationale and alternatives

**Automatic base-image ancestry validation** cannot rely on OCI manifests:
they do not prove parentage, and later layers can replace base files.
Exact-digest approval makes the trust decision explicit.

**Installation-wide custom images** force unrelated teams onto one dependency set.

**A raw image field in Agent Configuration** has no reusable ownership,
approval, or revision snapshot boundary.

**OCI image volumes** keep the OCE runtime image unchanged and mount a read-only
tool artifact at a fixed path. They could support relocatable toolchains without
a complete runtime variant. Kubernetes image volumes are stable from Kubernetes
1.36, but OpenShell does not currently expose caller-specified image volumes.
OpenShell issue [#5463](https://github.com/NVIDIA/OpenShell/issues/5463) tracks
that dependency. An artifact-backed profile can reuse the Agent selection and
revision snapshot model if that dependency becomes available.

**An init container and writable volume** supports older clusters but copies
content into mutable storage and adds ownership, cleanup, capacity, and
verification behavior. A sidecar or remote execution service changes CLI
process, filesystem, and workspace semantics.

## References

- [Current Installation and Agent Configuration boundary](../../docs/reference/configuration.md)
- [Runtime image build and provenance](../../deploy/runtime/README.md)
- [Image approval and immutability](../../docs/reference/security.md#image-approval-and-immutability)
- [Sandbox executable-path policy](../../docs/reference/sandbox-policies.md#authority-and-admission)
- [Agent revision Harness settings](0030-agent-harness-overrides.md)
- [Kubernetes image volumes](https://kubernetes.io/docs/concepts/storage/volumes/#image)
