---
status: Proposed
implementation_status: Partially implemented
author: ceckert
---

# Add a Gitea Repository Driver for native Git

- **ID:** RFC-20261130-gitea-repository-driver
- **Created:** 2026-11-30
- **Last updated:** 2026-11-30
- **Related:** [Repository credentials](0008-repository-credentials/index.md), [Credential Design 1.0](20261124-credential-design-1-0/index.md), and [per-Agent repository network policy](20261119-repository-network-policy.md).

<a id="problem-and-decision"></a>

## Summary

Add a Gitea Repository Driver so an operator can grant a Dedicated Agent read or write access to a selected private Gitea repository over HTTPS. The Agent uses native Git in the existing create, deploy, and work workflow. TokenService holds the Gitea credential, and Credential Proxy supplies it only for the approved Git routes.

## Motivation

The current [Repository policy composition](../../apps/controller/src/composition/repository-credentials/policy.ts) selects a GitHub implementation and loads its registry. Operators with private Gitea repositories need the same workflow without moving source to GitHub or putting a forge credential in an Agent's environment. The [Repository Driver contract](../../packages/contracts/src/drivers/repo/index.ts) already gives OCC repository discovery, binding resolution, and opaque provider identity.

<a id="scope"></a>

## Goals

- **G1.** Select a Gitea repository in the normal Agent workflow and clone, fetch, and push according to the deployed grant.
- **G2.** Enforce the selected forge origin, repository, and access level in the protected delivery path. Keep the Gitea credential outside the Agent.
- **G3.** Keep the GitHub implementation and its configuration compatible. Keep Gitea protocol and policy in its Driver implementation.

## Non-goals

Repository creation, import or synchronization between forges, webhooks, commit statuses, pull requests, issues, SSH, Git LFS, and arbitrary forge API access are outside this proposal.

<a id="design"></a>

## Proposal

Select Gitea through existing Repository Driver composition. Its Installation configuration supplies an HTTPS forge origin and an operator-managed registry of approved repositories per Namespace. Each entry binds an opaque repository reference to the provider instance, immutable Gitea repository ID, canonical owner/repository path, and maximum read or write access. An operator associates a managed static Credential Source with the entry. Use a dedicated Gitea account or other credential whose forge-side permissions are limited to the intended repository and operations. Reuse managed certificate trust for privately operated servers.

The Gitea Driver lists registered entries for the Namespace and resolves the existing Agent repository bindings. OCC applies existing exact Agent and Credential Source authorization. At deployment the Driver prepares native Git requests for the registered origin and path. Read permits upload-pack discovery and requests. Write additionally permits receive-pack discovery and requests. Credential Proxy uses the protected delivery and revocation lifecycle. Gitea transport and authentication details belong to the Driver or its owning Backend. OCC, Compute, and Sandbox consume the provider-neutral result. The Agent receives only non-secret runtime configuration. A missing or invalid Source, mismatched repository identity, unapproved destination, insecure origin, unexpected redirect, or unavailable protected delivery prevents access.

Bind origin, provider identity, repository ID, path, grant, and access to the admitted configuration. Recheck current registration at deployment and on existing continuation or reconfiguration boundaries. A changed registration requires admission again. Apply withdrawal and Stop to remove the applicable routes and credential binding. A Gitea account token's access to another repository grants the Agent no access to that repository.

## Interface changes

### APIs

Reuse Agent repository discovery, save, deployment, and withdrawal operations and managed static Credential Source registration. Repository discovery can include Gitea references when that Driver is selected.

### IAM

Reuse exact Agent permissions, Credential Source operate, and Namespace Repository policy. No new action or resource kind.

### Database entities

Reuse Repository bindings, Credential Sources, and saved deployment policy. Extend any GitHub-specific saved-policy validator to preserve the same exact-origin and exact-path constraints for Gitea. No new entity is proposed.

### Driver contracts

Add Gitea Installation configuration and provider-specific binding resolution. Native Git preparation must accept the configured provider origin and repository identity. Retain existing method signatures where they already carry those semantics. Keep provider-specific authentication and protocol behavior out of the common contract.

## Simplifications

Use one Repository Driver, one configured HTTPS origin per registration, and an explicit Namespace registry. Reuse the existing Credential Source and Git delivery paths. Start with native Git before considering a wider forge adapter.

## Acceptance Criteria

- **AC-1 (G1, G2).** In a test installation with a real disposable Gitea server or authorized disposable hosted repositories, register private repositories A and B. Deploy an Agent through the normal workflow with write access to A only. From its actual runtime, clone A, fetch it, and push a fixture commit to an authorized branch. Verify the commit at Gitea and attributable deployment activity.
- **AC-2 (G2).** Deny Git to B and deny an unauthorized host or alternate route, including a case where the underlying credential has broader forge rights. Deploy read-only access to A and deny a push. Verify Gitea sees no unauthorized mutation and the Agent cannot read the provider token.
- **AC-3 (G2).** Withdraw the grant or Stop the Agent and verify the previously admitted route stops working. Refuse setup with a missing credential or mismatched registry entry. Use the actual selected proxy and runtime for enforcement.
- **AC-4 (G3).** Run the existing GitHub Repository suite for shared contract or composition changes. GitHub selection continues to accept its existing settings.

## Delivery and verification

After RFC submission, record an implementation plan and select the first supported Dedicated runtime and Credential Proxy combination. Extend the existing real Agent QA workflow. Record exact tested runtime and forge versions, and clean up Agent, repository, and credential resources owned by the test. Keep verification-only settings in testing documentation.

## Rationale and alternatives

An external remote or standalone wrapper would bypass shared Repository admission and withdrawal. A full Gitea API adapter introduces operations that the Git workflow does not need. A host switch inside the GitHub Driver mixes distinct provider authority and authentication rules. A dedicated Driver with shared native Git delivery keeps provider ownership explicit and leaves later forge operations to separate review.

## First implementation and transport decision

The first delivery covers registered repository discovery, exact selection policy, and explicit refusal of unsupported runtime delivery. Add the credentialed repository identity check and Git request rules when a supported sender can enforce them. The stock OpenShell Git path documents an HTTP-on-port-443 exception. The existing protected native sender opens verified TLS and its credential backend currently uses prepared GitHub App grants. Enabling Gitea native Git requires either a proxy that enforces HTTPS for each credentialed request or an extension of the existing verified native sender with request-time, revocable static-Source custody. Maintainer feedback is requested on which backend should own that work. Acceptance criteria for Agent clone, push and withdrawal stay open until the chosen runtime passes the installed proof.
