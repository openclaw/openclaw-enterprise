---
status: Proposed
implementation_status: Partially implemented
author: eranco74
---

# Jira Cloud CLI credentials for managed plugins

**RFC-20261201-jira-cloud-cli-credentials** · Created 2026-12-01 · [Review PR #7761](https://github.com/openclaw/openclaw-enterprise/pull/7761) · [Implementation plan](../plans/20261201-jira-cloud-cli-credentials.md)

## Summary

Let an Agent use a reviewed `jira-cli` package to read and change Jira Cloud work with an unscoped Atlassian account API token. The selected [Plugin Driver](../../docs/reference/drivers/plugin.md) declares the CLI, its permitted requests, and a Basic credential slot. A static Credential Source keeps the token; the [Credential Proxy](../../docs/reference/credential-sources.md) substitutes it only into permitted Basic requests from the pinned worker executable. The Plugin's deployment projection records the authorization style needed by the Proxy. The package and Agent Configuration hold the Jira site and login without a token.

## Motivation

The [managed CLI catalog](../../apps/controller/src/drivers/plugin/managed-catalog.ts) supports a Bearer slot for Google Workspace. Jira Cloud requires `Authorization: Basic` with the account email and API token. `jira-cli` encodes the password placeholder inside that header, so the Proxy must use a Basic profile for this binding. The existing static Connection Template defines destinations without an authentication mode. An operator needs a reviewed Basic slot and an exact site policy before selecting a Jira account for an Agent.

## Goals

- Install a pinned `jira-cli` executable in the dedicated worker and its reviewed skill in the Gateway through the existing managed package path.
- Bind one ready static Source to one selected Jira Cloud site. Keep the token out of plugin files, Agent Configuration, workspace files, image layers, and logs.
- Permit the pinned CLI's reads and writes through the worker executable when its account and Connection Template allow them. Refuse an unapproved host, method, API path, credential Source, or withdrawn binding.
- Make the site and login explicit nonsecret Agent settings. A configuration mismatch must not send the credential to another site.

## Non-goals

The first release does not support Jira Server or Data Center, add per-command approval, or let an Agent install arbitrary plugins or binaries. The Agent can run destructive CLI commands when the account and Connection Template permit them.

## Proposal

Reuse the existing `static` Connection Template. It stores exact HTTP destinations and versioned policy, but no authentication mode. A caller creates a static Source under that Template and enters only its Jira API token into TokenService. The Template author limits the site, methods, and paths. Source grants and the Agent's Plugin selection determine who may use it.

The managed Jira package declares a static Basic slot with environment `JIRA_API_TOKEN`. Its selection records an exact `https://<site>.atlassian.net` URL. The Jira Plugin Driver validates that URL and derives the allowed host and reviewed requests from the pinned CLI: GET, POST, and PUT under `/rest/api/2/**`, `/rest/api/3/**`, and `/rest/agile/1.0/**`, plus DELETE under `/rest/api/2/**`. OCC intersects those requests with the selected Template's destinations before admitting the Agent revision. A Template can narrow the account's methods and paths. No wildcard host enters a network grant. The Sandbox requires the registered OCE request guard, which rejects plaintext HTTP before Basic substitution and checks the executable, selected site, method, and admitted API path. Other requests receive no token.

The Agent Configuration supplies `JIRA_SERVER` and `JIRA_LOGIN` as nonsecret `env.vars`, plus `JIRA_CONFIG_FILE` pointing to the package's token-free configuration file and `JIRA_AUTH_TYPE=basic`. The Jira Plugin Driver declares these four names for the dedicated worker. Kubernetes Compute copies their validated values into the worker's native Configuration. It does not copy the Agent's other `env.vars` through this Plugin path. The operator can pass a project with the CLI's `-p` flag. OCC rejects a Configuration that overrides the projected `JIRA_API_TOKEN` environment name, using the same collision check for every Plugin projection. A missing `JIRA_SERVER` stops the CLI; a different site cannot match the selected network or injection policy. The worker receives an inert placeholder for `JIRA_API_TOKEN` only after Source authorization and policy readiness. The `jira-cli` request contains a Basic-encoded login and placeholder. OpenShell's Basic profile resolves the password within that header after the Sandbox admits the executable, HTTPS destination, method, and path. If the selected OpenShell release cannot enforce that exact placement, deployment fails closed.

The reviewed package ships in the controller and runtime images under one release digest. It pins the `jira-cli` source, Linux amd64 and arm64 archives, installed binary hashes, and skill hash. A change to a published binary, skill, or admitted request list requires a new package version. Disabling the plugin or withdrawing its Source follows the existing Agent revision and Credential Proxy withdrawal lifecycle. A running turn may finish under the prior revision; subsequent use must be denied after withdrawal completes.

## Interface changes

### APIs

No new API route or request shape. Reuse the existing `static` Connection Template contract for exact destinations. The Agent Plugin selection uses the existing opaque `driverPolicy` field for the exact site URL and Source binding.

### IAM

No new actions. Reuse Installation administration for Template management, exact Source `operate` for binding, and Agent update and deploy authority. The Agent service principal must also be able to operate the selected Source at deployment.

### Database entities

No SQL schema change. The existing static Template and Source records hold route policy and credential custody. The Agent revision persists the Source reference, selected site, reviewed requests, and an optional `authorizationStyle` in its credential projection; an omitted style continues to mean Bearer for existing revisions. TokenService retains the API token in its existing private store.

### Driver contracts

Extend Plugin deployment projection with an optional `authorizationStyle` (`bearer` or `basic`). Only a Plugin binding may request Basic style. The Plugin Driver selects Basic for Jira and supplies the exact destination requests. The OpenShell Credential Proxy creates a matching Provider profile; the Sandbox admits only the reviewed executable, host, method, and path. Other Proxy or Sandbox implementations must refuse unsupported Basic substitution. The Jira Plugin Driver declares its required nonsecret worker settings. Compute projects only those declared Configuration values into the worker; platform code validates and composes the Driver's declarations.

## Simplifications

Keeping the slot Bearer-only would be simpler but cannot authenticate Jira Cloud API tokens with `jira-cli`. Putting the token in `env.vars` would bypass Source custody and request-scoped substitution. A Jira-specific connection mode would duplicate the existing static destination Template and couple route policy to an authentication format. This proposal reuses the managed package, Source, Template, Sandbox, and Proxy lifecycle. It adds no service or platform resource.

## Acceptance Criteria

- **AC-1 — Read:** Given an authorized dedicated OpenClaw Agent, a ready static Source containing an Atlassian account API token without scopes, a `static` Template limited to its Jira Cloud site, and matching nonsecret settings, a normal Agent turn runs the pinned CLI and receives an issue read. Record the Agent revision, image and package digests, request policy, and sanitized result.
- **AC-2 — Write:** With the same Agent and an authorized Template, a normal Agent turn adds a comment to a disposable synthetic Jira issue. Direct CLI checks create an issue, edit it, and delete it through that receiver. Verify authenticated requests, their methods and paths, and the issue state after each change. A live write requires a separately selected disposable issue.
- **AC-3 — Deny:** With the same Agent, a different site, a path outside the reviewed API roots, and an override of `JIRA_API_TOKEN` each fail without forwarding a token. A Template that permits only GET issue requests must not grant writes. Verify the upstream request count and Sandbox or admission refusal with real policy enforcement.
- **AC-4 — Withdraw:** While the Jira-enabled Agent revision remains active, withdraw its Source. Verify revocation and Provider removal, then start a fresh worker and confirm the Jira CLI cannot receive the credential. This checks in-place withdrawal on the selected revision.
- **AC-5 — Disable:** Stop the active Agent revision, clear its Jira Plugin selection, and deploy the changed revision. Verify the deployment no longer contains the Jira binding or Provider and the CLI cannot use the former Source.
- **AC-6 — Package:** Build both image platforms and verify the installed executable, skill, and release hashes. A missing or altered artifact prevents readiness.

## Delivery and verification

The RFC was submitted for review in PR #7761 before implementation. The upstream refresh keeps the existing static Template contract and adds only the authorization style needed by the Plugin credential projection. Implement the projection, OpenShell Provider profile, reviewed package, Sandbox request policy, and real Agent workflow integration as one connected delivery. The integration test must exercise the real Agent caller, a write, plaintext HTTP denial before substitution, and meaningful route denial. A live Jira read requires an authorized test account and harmless issue; fixture results alone cannot establish it. Do not perform a live write without a disposable issue.

## Rationale and alternatives

Jira Data Center PATs can use the CLI's Bearer mode, but that does not authenticate Jira Cloud API tokens. A local token-bearing file or environment value would give the worker a usable secret outside the Proxy policy. The proposed Basic placement uses OpenShell's existing placeholder resolution and keeps the Source and request authority in the current platform primitives.

## References

- [Managed plugin package conventions](../../apps/controller/plugins/README.md)
- [Credential Design 1.0](20261124-credential-design-1-0/index.md)
- [`jira-cli` v1.7.0 authentication](https://github.com/ankitpokhrel/jira-cli/blob/v1.7.0/pkg/jira/client.go)
