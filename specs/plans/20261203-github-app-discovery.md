---
rfc: ../rfcs/20261203-github-app-discovery.md
---

# Deliver GitHub App discovery

**RFC-20261203-github-app-discovery** · Planned · [Console workflow and decisions](../rfcs/20261203-github-app-discovery.md)

Add Console discovery alongside the existing file setup in
[Credential Design 1.0](../rfcs/20261124-credential-design-1-0/index.md).
The operator starts the API and Worker with the same GitHub Backend settings.
If the operator sets `registryPath`, keep using the file for repositories and
grants, subject to the configured repository limits.

For Console discovery, use TokenService delivery. Omit `registryPath`, prepared
sender settings and `repositoryNetworkPolicyCeiling`. Reject startup if that
ceiling is present, even as `[]`. In Helm, leave
`repositoryCredentials.registryConfigMapName` empty.
Keep the trusted Backend, origin, duration, delivery and Sandbox network
restrictions. Start with no imported grants. Require fresh setup for incompatible
state. Never combine lists or fall back to the file.

## 1. The administrator connects the App

Extend [Client registration](../../apps/controller/src/console/credential-clients.mts).
OCC derives the file settings or Console options from the configured GitHub
integration. Offer only scopes the selected TokenService supports. Show any
fixed URL limit and explain the
[OpenShell trust decision](../rfcs/20261203-github-app-discovery.md#where-the-key-goes)
before the administrator submits a key.

The Console keeps the key in memory for at most five minutes. It sends the key
over the protected connection for preview and again on Save. Clear it on
completion, cancellation, error or expiry. Each server request releases its
copy. Exclude keys, JWTs and discovery tokens from responses, logs, audits,
Agent credentials and Agents.

[OCC](../../packages/occ/src/credential-client-administration.ts) checks the
session and Installation authority before reading the key. It verifies the
App and lists user and organization accounts. On Save it checks each choice
again, including origin, numeric IDs, login, account type, status and permissions.
Reject an empty selection, duplicates or changed details. Derive exact token
URLs from verified installations before storing the key.

Use the existing [registration recovery](../../packages/occ/src/credential-client-cleanup.ts).
Match retries to the same reservation. Recheck rights, Namespace and storage
receipt before publication. A lost reply can hide a successful or late write.
Keep uncertain Clients unavailable. Delete only confirmed orphans.

**Proof for AC-1.** Cancel after preview, expire the form and change an account
or the caller’s rights before Save. None may publish access. Lose a successful
reply and retry. Verify one Client, safe cleanup and an attributable audit.

## 2. OCC refreshes the account on demand

Use one GitHub integration for discovery in the API and Worker. It owns the
GitHub requests, approval checks and errors. TokenService needs no catalog
operations or GitHub store selector. Keep public Client reads unchanged.

Preview and rotation verify the supplied key. For discovery after registration,
OCC loads the Client and checks its scope, original store and trusted origin.
Serialize reads with rotation and retirement. Use the same signer in both
cases. Fix the claims and lifetime, including the numeric App ID as issuer.
Only the trusted integration receives the discovery JWT. When OCC stores the
key, sign inside the private store callback.

When OpenShell stores the key, an operator must set `--enable-secret-reveal true`
on the OpenShell Gateway to allow discovery with the saved key. This lets
authorized operators read all accessible Workspace Secrets on that Gateway.
The setting cannot be limited to one key. OCC never enables it automatically.
Existing Providers can renew tokens with it off.

The Worker checks membership again before activation. Give it a separate
operator certificate at its configured TLS paths only if you accept that
authority. Leave Worker access off by default. Without the certificate, block
activation that requires this check. File-based Git and existing Provider
renewal can continue.

TokenService calls `RevealSecret` over the operator mutual TLS connection
(`operatorTls`) for the Client’s registered Workspace Secret. It keeps the
long-lived key in OCC memory only and verifies ownership before signing.
It never copies the key to another Client or sends it to an Agent.

The Gateway looks up the Secret by name. A replacement can have the same name.
TokenService requires a ready Namespace and its exclusive Workspace. Before and
after the read, it checks the [Workspace, Secret ID, owner and digest of allowed
token URLs](https://github.com/openclaw/openclaw-enterprise/blob/959313b14f17aefa311491610b5e9c7bf1248816/apps/controller/src/drivers/token-service/openshell/workspace-secret.ts)
against the Client registration. It discards the key if any check fails or the
resource version changes. If a replacement exposed a private key, the App owner
must revoke that key at GitHub.

OCC uses the JWT to list and inspect installations. To list repositories, it
requests a temporary token at the approved installation URL with only metadata
read permission. Omitting permissions can give the token the App’s full access.
Keep OpenShell’s original URL list even when the last approval is removed.
Require both a current approval and an allowed URL. Check scope and expiry.
Create no Provider. OCC attempts to revoke the temporary token even after
rejection or cancellation, with a separate cleanup deadline. Report
possible exposure until expiry if cleanup is uncertain.

Follow both lists to completion on the trusted origin and path. Bound time,
pages and bytes. Reject redirects and inconsistent identities. Entries can move
between pages. Confirm an omission by checking the exact installation or
repository ID and reviewed path. Refuse an incomplete result. Keep unverified
grants intact and act on losses already confirmed for other entries.

**Proof for AC-5.** Exercise page changes, interrupted requests, uncertain
revocation and key replacement. Check redaction. Use a real Gateway with
reveal on and off. With reveal off, verify supplied-key registration, rotation,
removal, Provider renewal and [configured Git](https://github.com/openclaw/openclaw-enterprise/pull/7870).
Stored-key checks must fail even on reuse. OpenShell currently fixes 1–16 URLs
at registration. [#6141](https://github.com/ai-openshell/openshell/issues/6141)
only affects editing those URLs. [#6188](https://github.com/ai-openshell/openshell/issues/6188)
is optional and does not block Credential Design 1.0.

## 3. The administrator grants access and the editor selects a repository

Save the reviewed ID, path and Namespace grants for this Client and account
in PostgreSQL. Check the policy version on every edit. Require explicit approval
for pull request creation. Allow reductions offline. A rename, transfer, reused
path or broader access requires fresh review.

The [Agent editor](../../apps/controller/src/console/agents/repositories.mts)
must retain the assigned Client and account when the list is empty. Only an
Installation administrator can change the pair. Check Namespace Agent creation
or exact Agent update on direct requests too. Filter choices and details by
caller. The editor returns the verified identity and review value unchanged.
Removing the last selection keeps the assignment and grants no access.

**Proof for AC-2.** Use PostgreSQL and a disposable Installation for each
custodian. Register once. Give Docs Read on `acme/site`. Save an empty assignment.
Sign in as a separate editor and reload. Verify the editor can select the site
but cannot switch accounts. Deploy, fetch a known commit and verify push denial.

Add `acme/docs` at GitHub after startup. Refresh, grant, select and deploy again.
Fetch both repositories with Read. Then grant Write on `acme/docs` and deploy
a revision that selects only `acme/docs` with Write. Verify the push succeeds.
Keep `acme/site` at Read.

Compare configuration hashes, process start times, Pod IDs and restart counts.
Record revisions, actual binaries and redacted results. Label simulated Console
and GitHub evidence.

## 4. OCC enforces each grant through retirement

Use the [built-in repository policy](../../apps/controller/src/drivers/repo/github/policy.ts)
to derive the catalog, bindings and network access. Preserve custom policy and
standing approval checks. No Agent Plugin, new public Repo Driver operation or
additional Agent REST route is needed.

At [deployment](../../packages/occ/src/agent-deployment-admission.ts), verify
current GitHub membership and permissions even on [Source reuse](../../packages/occ/src/managed-credential-sources.ts).
Share a Source only for the same TokenService instance, Namespace, Client,
installation, repository IDs, paths and token permissions. Each Agent keeps
its own request rules. Refuse mixed permissions or more than 16 repositories.

Check deployment authority, Agent identity and placement. Require Source
creation rights or `operate` on reuse. OCC captures the policy version itself.
After discovery, check the draft, authority, version, owner and grants under
lock before publication. Repeat before Worker activation. Discard unused
preparations.

Use the Source’s existing Client reference when a credential depends on a
registration. Keep one authoritative Client ID for GitHub and template
OAuth, including public OAuth Clients without a secret. Check the Client kind,
issuer and scope. For private material, verify the owning TokenService
instance and store identity. Keep the key private and block Client
deletion while a Source depends on it.

Resolve repository references and any narrower Agent permissions in OCC.
Pass one scope to the issuer. For Console choices, include the App, installation,
repository IDs and full paths. A configured registry can supply short names.
The OCC issuer verifies the missing identities with GitHub before publication.
OpenShell requires full names and IDs up front.

Keep the reviewed version through every publication transaction, including
the step that enables OpenShell renewal. Reject a version change even if the
administrator restored the original grants. Test a change during issuance.

OCC checks delivery and renewal, including Box. Its GitHub issuer reads the
current Client key and mints within the saved scope. The OpenShell adapter
binds a Workspace Secret reference, exact token URL, repository IDs and
permissions. The Provider can renew without reading the key into OCC.

**Optional shared maximum.** Only a separate administrator API request can
restrict a repository ID across Clients. Reject mixed edits. An absent limit
adds no restriction. Persist an explicit denial across renames and removal of
the last grant. Explain a binding limit in the form. Defer Installation-wide
Console administration.

A saved reduction or confirmed loss blocks new use. Audit who triggered the
check. Record withdrawal for every affected queued or running revision, even
when that caller cannot operate the Agent. Manual Source withdrawal retains
its own authorization. Retry until cleanup succeeds. Reapproval cannot cancel
withdrawal. Keep other authorized users. Retire unused automatic Sources after
the deployment window and last reference. Delete manual Sources explicitly.
Report remote retirement only after moving remaining users and removing the
old Secret.

**Proof for AC-3 and AC-4.** Extend [PostgreSQL admission](../../tests/integration/postgres-staged-github-source-admission.test.ts).
Edit, rename and remove through one of two Clients. The other keeps its own
reviewed path until its check detects loss. Lower a shared maximum separately.
Both Clients must obey it. Clearing it must restore nothing.

Exercise stale deployments, unauthorized reuse and loss before activation.
Have an editor discover loss while a Provider renews. Verify withdrawal reaches
queued and running revisions, survives reapproval and blocks forbidden requests.
Rotate the Client secret and renew through the same Client. Refuse Client
deletion until the last dependent Source is gone. Verify both confidential
and public OAuth Clients. Retire a shared credential while an authorized
reader continues.
Check Box delivery separately. Update the Console stories, guides, API,
Driver references and Source flow with the implementation.
