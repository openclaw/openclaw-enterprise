---
created: "2026-11-30"
updated: "2026-11-30"
last_updated_session: "authoring-run/255467f3-ed51-49b1-9722-c395d7a439d3"
---

# Gitea repository policy flow

## Overview

An Installation can load Gitea repository policy. The Agent workflow can list
and validate repository selections. The current path ends at deployment refusal
because stock credential delivery has no qualified Gitea sender.

## Entry Points

- `apps/controller/src/composition/repository-credentials/gitea.ts:loadGiteaRepositoryPolicy`
  reads the Installation registry during startup.
- `apps/controller/src/http/agents.ts:listRepositoryOptions` handles Agent
  repository discovery.
- `packages/occ/src/repository-policy.ts:admitRepositoryCredentials` applies the
  deployment guard.

## Flow

```mermaid
graph TD
  Start["Read Installation Backend and registry"] --> Load{"Validate Gitea registration"}
  Load -->|Invalid| RefuseStartup["Refuse Repository Driver startup"]
  Load -->|Valid| Options["List repository choices for the authorized Namespace"]
  Options --> Resolve{"Resolve selected repository and profile"}
  Resolve -->|Refused| RejectSelection["Reject the selection"]
  Resolve -->|Approved| Save["Save repository reference and profile"]
  Save --> Deploy["Recheck selection at deployment"]
  Deploy --> RejectDelivery["Refuse delivery without a verified protected Git recipient"]
```

## Execution Trace

### 1. Load the Installation registry

`apps/controller/src/composition/repository-credentials/gitea.ts:loadGiteaRepositoryPolicy`
loads the Backend's registry. The Driver validates the HTTPS origin, rejects
duplicate repository paths and IDs, and associates each Namespace entry with a
registered Source ID and maximum access. Startup rejects the registry if its
Backend ID differs from the selected Backend.

### 2. List and resolve the Agent selection

`packages/occ/src/repository-policy.ts:listRepositoryOptions` authorizes discovery
before asking the Driver for choices. `apps/controller/src/drivers/repo/gitea/policy.ts:resolve`
checks the Namespace and profile. It builds a grant from the registered forge,
repository and Source identity. The API can save the selected reference and
profile. Discovery does not return Source IDs.

### 3. Refuse an unqualified delivery path

`packages/occ/src/repository-policy.ts:admitRepositoryCredentials` rechecks the
selection. A Gitea binding requires a verified protected Git recipient. Stock
delivery has no such path, so the controller refuses the deployment. It does
not start a repository credential Provider or issue an Agent Git credential.

### 4. Verify forge identity in the provider test

`apps/controller/src/drivers/repo/gitea/policy.ts:verifyRepositoryIdentity`
reconstructs the registered binding and requests its repository metadata over
HTTPS without redirects. It compares the private repository's numeric ID and
canonical path. The real Gitea fixture verifies this Driver operation. The
stock deployment path does not reach this probe.

## Debugging and Verification

Run `node --test tests/conformance/gitea-repository-policy.test.ts` for registry,
scope, and grant checks. The [Agent API test](../../../tests/integration/repository-credentials-admission.test.mjs) verifies authorized discovery, save, and deployment refusal. See the [repository test guide](../../testing/repository-credentials.md)
for the real Gitea fixture. A passing provider probe does not establish
protected clone, fetch, push, or withdrawal.

## Related docs

- [Agent repository credential flow](../agent-repository-credentials.md)
- [Gitea Repository Driver](../../reference/repository-credentials/gitea.md)
- [Implementation plan](../../../specs/plans/20261130-gitea-repository-driver.md)

## Manual Notes

## Changelog

- 2026-11-30 10:54: Record Gitea startup, Agent selection, and protected delivery refusal. (authoring-run/255467f3-ed51-49b1-9722-c395d7a439d3 - 26021fb2de86689a78b2df1251107c417ff7adda)
