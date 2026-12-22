---
status: Proposed
implementation_status: Partially implemented
author: russellb
---

# Proposal: Configure native Git with a GitHub PAT in the Console

- **ID:** RFC-20261221-console-native-git-pat
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation plan:** [Console setup for native Git](../plans/20261221-console-native-git-pat.md)
- **Related:** [Native Git PAT delivery #7153](https://github.com/openclaw/openclaw-enterprise/pull/7153), [local launcher proposal #7149](https://github.com/openclaw/openclaw-enterprise/pull/7149)

## Summary

Let Agents use native Git with a fine-grained GitHub personal access token
(PAT) configured through the Console. This flow uses a Namespace Credential
Source and requires no GitHub App Client or account assignment. OpenClaw
Control Plane (OCC) uses its existing repository policy, IAM checks, and
OpenShell native Git delivery.

## Motivation

The [current setup](../../docs/guides/repository-credentials/repository-token.md)
enrolls the PAT through the Source API, then an operator adds the Source to an
Installation registry file shared by the API and Worker. The Console’s GitHub
App setup uses database-backed approvals, but it requires an App installation.
A GitHub Static Template authorizes REST destinations and cannot enroll a
native Git PAT. Administrators of hosted installations need a way to approve
PAT-backed native Git without editing the Installation deployment.

## Proposal

### Enroll the token and approve its use

In **Credentials → Create Credential Source**, add a **GitHub repository token**
preset for the Agent’s Namespace. Show it when the Installation has the
Console-managed GitHub Backend, OCC TokenService, and a supported OpenShell
Sandbox and Credential Proxy. The form submits the existing static Source
request with `provider_preset: github`, the repository ceiling, and the
write-only PAT. The caller needs the existing Credential Source `create`
permission in the Namespace. The token owner verifies the actual GitHub
repository selection and permissions during enrollment and replacement.
GitHub enforces those permissions.

After enrollment, a caller with Installation `administer` and read access to
the Source opens **Manage repository access**. Use the existing GitHub
repository administration gate to grant Read or Write for a subset of the
Source's repository ceiling in its Namespace. A Source can exist before any
approval. Enrollment and ceiling changes grant no Namespace access. The Console
can return to the policy for an existing Source after an interrupted setup.

Apply existing Installation repository restrictions to the same repository
regardless of Git credential. The Console-managed Installation limits use
GitHub repository IDs, so the GitHub Backend must establish the repository's
identity before applying those limits. Refuse approval if the identity needed
for that decision is unavailable.

OCC saves the approval in PostgreSQL and audits the administrator, Source,
Namespace, repository and approved access. An approval change uses the version
of the policy the administrator reviewed. A stale request returns a conflict
and the Console reloads the saved approval.

### Select repositories and deploy

On a saved Agent, the **Repositories** page lists PAT Sources the editor can
read, with repositories approved for that Namespace. The editor selects one
PAT Source and explicit Read or Write per repository. Saving requires the
existing Agent `update` permission and exact Source `operate` for both the
editor and Agent service principal. Deploying uses the existing Agent,
SandboxPolicy, and Source checks. Each revision uses one Git credential.
Reject mixed PAT Sources and mixed PAT and App selections. Use the existing
repository assignment concurrency protection.

OCC rechecks the current Namespace approval and Source ceiling before
deployment, saves the exact Git grants on the revision, and records the
Provider copy in the deployment transaction. Use the existing Repo policy
projection for native Git. The Worker checks the same current approval, Source
authority and revision grants before the first delivery and on each renewal.
Use the existing delivery fences for policy changes that race a Provider write.
The Worker delivers the PAT to the OpenShell Provider for that Git binding.
The workload receives its existing placeholder. PAT-backed access covers Git clone, fetch
and, for Write, push over HTTPS.

This diagram shows the proposed hosted approval and selection path. The solid
arrow shows the existing native Git delivery integration.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Admin["<b>Administrator</b><br/>Credentials"]
  Editor["<b>Agent editor</b><br/>Repositories"]
  Policy["<b>OCC repository policy</b><br/>Namespace approval"]
  Worker["<b>OCE Worker</b><br/>Revision and renewal"]
  OpenShell["<b>OpenShell</b><br/>Native Git delivery"]
  Admin -.->|approve Source and repositories| Policy
  Editor -.->|save and deploy| Policy
  Policy -.->|authorize delivery| Worker
  Worker -->|deliver credential| OpenShell
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef data fill:#EAF2FA,stroke:#8098B4,color:#344054,stroke-width:1px
  classDef runtime fill:#EAF6F3,stroke:#6D9F92,color:#344054,stroke-width:1px
  class Admin,Editor actor
  class Policy data
  class Worker,OpenShell runtime
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Withdraw approval and handle failures

Removing an approval or reducing it below a saved grant blocks deployment and
further loans for that binding. Reuse existing withdrawal and Provider
retirement. A disconnected Sandbox can still use its last loan until the
existing expiry. For immediate upstream revocation, revoke the PAT in GitHub.
New or wider approval requires a new Agent deployment. Keep clearing access and
stopping an Agent available when the Source is unreadable or removed. Source
deletion remains blocked while it has approvals or unretired Provider copies.

The configured registry mode and Console-managed GitHub App grants keep their
respective policy paths. The existing PAT delivery and rotation workflow
continues to own token replacement and uncertain writes. Direct GitHub REST,
GraphQL, SSH, and hosted rollout are outside this proposal.

## Interface changes

### APIs

- Use the existing Namespace Credential Source API for enrollment and
  replacement.
- Add read and version-checked write operations for Namespace repository
  approval on a PAT Source. The response contains repository names, access
  levels and the policy version. It carries no token.
- Extend the Agent repository options and draft APIs with a PAT Source
  selection and approved references. Retain the App selection contract. Keep
  Source identity out of catalog results for callers without Source read.

### IAM

Reuse the selected IAM Driver and existing resource actions. Source enrollment,
discovery, and replacement use `credential_source:create`, exact `read`, and
exact `update`, respectively. Repository administration uses Installation
`administer`. Draft saves use Agent `update` and exact Source `operate` for the
caller and Agent principal. Deployment uses Agent `deploy` and `manage_policy`,
SandboxPolicy `read` and `update`, the existing Configuration checks, and exact
Source `operate` for the caller and Agent principal. Clearing access and stopping
an Agent continue to use their existing Agent permissions.

### Database entities

OCC stores the Namespace approval, Source reference, repository names,
access levels and policy version in PostgreSQL. The TokenService owns the
credential value and the existing copy record tracks delivery. Policy saves,
withdrawal work, and audit evidence commit together.

### Driver contracts

No proposed changes to the public TokenService, Repo, Sandbox, or Credential
Proxy contracts. OCC resolves approved repository bindings from its policy
store and passes them through the existing native Git admission and delivery
path.

## Simplifications

A Console form alone can enroll a Source and improve the configured Agent
picker. It still leaves the registry edit with the hosted operator. Managing
approval in the Source ceiling would remove that step at the cost of letting a
Source editor widen Namespace repository policy. The proposed approval belongs
to the existing repository policy owner and removes per-repository deployment
configuration from the hosted workflow.

## Acceptance Criteria

- **AC-1.** On a hosted-equivalent OpenShell installation in Console-managed
  mode, an Installation administrator enrolls a fine-grained PAT and approves
  a private repository in the Console. An editor saves, deploys and clones
  through ordinary HTTPS Git without any registry edit or App. Verify the
  private commit and that no PAT appears in responses or the Agent environment.
- **AC-2.** Verify that the same Agent cannot push to a Read repository, read an
  unapproved private repository, or use the binding for REST. Verify that a
  separately approved Write grant can push to a disposable branch.
- **AC-3.** With a PAT and no App Client, verify that an Installation Read cap
  blocks Write and a deny blocks repository approval. Verify that enrollment or
  a wider Source ceiling grants no access. Reuse the existing Source, Agent,
  and SandboxPolicy denials for enrollment, discovery, save, and deploy. A stale
  approval fails without overwriting the current policy.
- **AC-4.** Remove an approval during an active revision. Verify new deployment
  and renewal are refused, the existing expiry bounds continued access, and
  Stop and Provider retirement allow Source deletion after approvals are removed.
- **AC-5.** Exercise the existing GitHub App and configured-registry Agent paths
  after the change.

## Delivery and verification

The Console can enroll a PAT and select its approved repositories with a
configured registry. See the [setup guide](../../docs/guides/repository-credentials/repository-token.md).
Console-managed Namespace approval still requires a repository identity check
that preserves Installation limits across credentials. See the
[implementation plan](../plans/20261221-console-native-git-pat.md) for verification.
