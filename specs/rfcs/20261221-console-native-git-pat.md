---
status: Proposed
implementation_status: Not implemented
author: russellb
---

# Proposal: Configure native Git with a GitHub PAT in the Console

- **ID:** RFC-20261221-console-native-git-pat
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation plan:** [Console setup for native Git](../plans/20261221-console-native-git-pat.md)
- **Related:** [Native Git PAT delivery #7153](https://github.com/openclaw/openclaw-enterprise/pull/7153), [local launcher proposal #7149](https://github.com/openclaw/openclaw-enterprise/pull/7149)

## Summary

Let an Installation administrator enroll a fine-grained GitHub personal access
token (PAT) and approve repositories for its Namespace in the Console. An Agent
editor can then select the approved repositories, save Read or Write for each
one, and deploy. OpenClaw Control Plane (OCC) stores the approval in its
repository policy and uses the existing OpenShell native Git delivery path.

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
write-only PAT. The administrator verifies the actual GitHub repository
selection and permissions during enrollment and replacement. GitHub enforces
those permissions. OCC applies its own policy to the routes it authorizes.

After enrollment, an Installation administrator with Source `operate` opens
**Manage repository access** from the Source. The Console lists the repositories
in the Source ceiling. The administrator approves a subset for its Namespace
and sets the maximum Read or Write for each repository. The Source stays in its
original Namespace. A Source can exist before any approval, and adding a
repository to its ceiling creates no Namespace approval. The Console can return
to the approval step for an existing Source after an interrupted setup.

OCC saves the approval in PostgreSQL and audits the administrator, Source,
Namespace, repository and approved access. An approval change uses the version
of the policy the administrator reviewed. A stale request returns a conflict
and the Console reloads the saved approval.

### Select repositories and deploy

The Agent’s **Repositories** page lets an editor choose a PAT Source with
approved repositories and explicit Read or Write access for each selection.
The Console filters choices through exact Source read authority. The API
checks exact Source `operate` and the Agent permission on save. Deployment also
checks the Agent service principal’s source grant. Each revision uses one Git
credential. Reject combinations of PAT Sources and combinations of a PAT with
a GitHub App. Source selection uses the saved Agent draft and existing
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

Reuse the Installation administrator gate for repository administration and
the existing exact Source and Agent permissions. Source enrollment alone
grants no Agent access. Clearing access and stopping an Agent continue to use
Agent permissions.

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
- **AC-3.** Verify that Source enrollment or widening its ceiling does not
  enable unapproved access. A caller without the respective authority cannot
  read the Source in the picker, approve the repository, save it or deploy it.
  A stale concurrent approval write fails without overwriting the current policy.
- **AC-4.** Remove an approval during an active revision. Verify new deployment
  and renewal are refused, the existing expiry bounds continued access, and
  Stop and Provider retirement allow Source deletion after approvals are removed.
- **AC-5.** Exercise the existing GitHub App and configured-registry Agent paths
  after the change.

## Delivery and verification

See the [implementation plan](../plans/20261221-console-native-git-pat.md).
This proposal has no implementation or installed verification.
