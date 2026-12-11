---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Deploy imported plugins to dedicated Codex Agents

An Agent owner who uses a Codex model API key needs to read skills and call remote Model Context Protocol (MCP) tools from one [Namespace release](20261105-dedicated-openclaw-plugin-import.md). Use `occ-plugin` to install that release as a local Codex plugin. Keep hosted Codex discovery and enablement in `codex-plugin`.

## Interface changes

### APIs

[Catalog requests](../../docs/reference/drivers/plugin.md#selection-and-catalogs) can specify `"catalog": "namespace"` to read published releases without a hosted account. The OpenClaw Control Plane (OCC) appends readable releases to the first page of a combined catalog. External catalog searches receive no Namespace releases.

For MCP details, send `managedConnection` with the published slot and either a Source ID or explicit `sourceId: null` for anonymous discovery. Both use the same MCP client and network checks. Listing tools grants no runtime access.

### IAM

Reuse Agent `create` or saved Agent `read` and `update`, plus Namespace `read`. OCC checks Source grants before resolving credentials. Each server can use a managed account, connect anonymously if the release permits it, or remain disconnected. Save `public: true` and the selected tool names for a public connection. Never retry a failed managed connection anonymously. Reject public destinations that could receive injected credentials.

### Database entities

Use `occ-plugin:<name>@<version>` for bundled and published releases. Reserve bundled IDs and serialize publication in the Namespace so a second archive cannot replace a release. An identical retry reuses the stored release. Keep the files in `occ.plugin_releases`. The Agent selects the ID and component settings. Each revision pins the Driver, selections, digest, skill sizes and MCP endpoints. Keep credentials out of plugin files.

### Driver contracts

- The [Plugin Driver](../../docs/reference/drivers/plugin.md) declares whether discovery needs a credential. OCC calls `discoveryAccount(source)` to check the bound Source for a saved Agent and again before resolving a token for a hosted read. The [Codex Driver](../../docs/reference/drivers/codex-plugin.md) searches the hosted catalog with a Codex OAuth or PAT Source. At deployment, resolve saved names through the same live catalog and freeze exact credential routes in the Agent revision. Grant install access only to enabled selections. OCC reads authorized Namespace releases without the model credential. Deployment admission checks the selected plugins separately.
- [Compute](../../docs/reference/drivers/compute.md) verifies the selected content. OpenClaw loads skills on the Gateway. Codex installs the generated local marketplace, checks its skills and MCP tool lists, and blocks readiness on a mismatch.
- Kubernetes mounts read-only ConfigMaps when it owns the Harness Pod. A [Sandbox](../../docs/reference/drivers/sandbox.md) that provisions the Codex Harness must accept inline files. Managed MCP also requires credential delivery to the approved executable and endpoint. OpenShell supplies that support.

## Simplifications

The OCC Plugin Driver loads bundled packages and published archives into one release model. The Driver applies the Agent’s account, tool and approval settings to the release. Compute renders the Gateway and worker from one plan. Sandbox derives its policy from the same plan function. The loaders verify their own artifacts. One release digest covers skills and servers. One native install replaces separate skill and MCP setup on Codex. Keep package verification independent of ConfigMap delivery so a future image can carry the same reviewed content.

### Future support for multiple Drivers

Each Agent has one Plugin Driver. A future design could record the owner and digest per selection, group entries by Driver and verify a combined Codex configuration. Installing each catalog in sequence would overwrite settings. Mixed ownership is outside this proposal.

## Acceptance Criteria

- **AC-1.** A Namespace reader with Agent permissions can find imports without access to the hosted model credential. An unauthorized reader cannot fetch release details. With a model API key, hosted search stays unavailable and OCC resolves no token.
- **AC-2.** On dedicated OpenClaw, load and select public tools. Verify that the endpoint receives no credentials and that the Gateway enforces the selected tool names and approvals.
- **AC-3.** Deploy a mixed release to a dedicated Codex Agent with an API key. Verify companion reads, the selected tools and replacement after a tool change. Codex enforces tool enablement and rejects per-tool approval overrides. Verify that a missing managed credential blocks deployment.
