---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# Deploy imported plugins to dedicated Codex Agents

An Agent owner who uses a Codex model API key needs to read skills and call remote Model Context Protocol (MCP) tools from one [Namespace release](20261105-dedicated-openclaw-plugin-import.md). Use `occ-plugin` to install that release as a local Codex plugin. Keep hosted Codex discovery and enablement in `codex-plugin`.

## Interface changes

### APIs

[Catalog requests](../../docs/reference/drivers/plugin.md#selection-and-catalogs) can specify `"catalog": "namespace"` to read published releases without a hosted account. Use `"catalog": "combined"` to include compatible bundled plugins. The OpenClaw Control Plane (OCC) appends readable releases on the first page. External catalog searches receive no Namespace releases.

Bundled and published entries expose `releaseSha256` in the Agent catalog. Copy it to the selection’s top-level `releaseSha256` when enabling a release, including skills without accounts. Saving and deploying check that the selected digest still matches. Removing the last connection keeps the selection pinned. Only component settings belong in `driverPolicy`, so credential-free selections remain removable when the driver is unavailable.

For MCP details, send `managedConnection` with the published slot and either a Source ID or explicit `sourceId: null` for anonymous discovery. Both use the same MCP client and network checks. Listing tools grants no runtime access.

### IAM

Reuse Agent `create` or saved Agent `read` and `update`, plus Namespace `read`. OCC checks Source grants before resolving credentials. Each server can use a managed account, connect anonymously if the release permits it, or remain disconnected. Use the same required `sourceId` for discovery and saved settings. A null value selects public access. Omit the server to disconnect it. The keys of its `tools` map enable exact tool names. Each value is an empty object or a policy override. An empty map permits account setup in a draft. Never retry a failed managed connection anonymously. Reject public destinations that could receive injected credentials.

### Database entities

Use `occ-plugin:<name>@<version>` for bundled and published releases. Reserve bundled IDs and serialize publication in the Namespace so a second archive cannot replace a release. An identical retry reuses the stored release. Keep the files in `occ.plugin_releases`. Record skill sizes and text eligibility in the release summary. The Agent selects the ID and component settings. Each revision pins the Driver, selections and release summaries, including digests and MCP endpoints. The Harness adapter chooses the installation format when it materializes the revision. Keep credentials out of plugin files.

### Driver contracts

For [direct MCP imports](../../docs/reference/namespace-plugin-releases.md), OCC passes the HTTPS URL and optional display name to `PluginDriver.inspectMcpUrl`. The Driver validates the endpoint without contacting it and returns a package with one server. The URL determines the plugin ID. Changing the display name requires another preview but preserves that ID. A Driver that omits this method cannot accept a direct URL.

A GitHub import uses `inspectPackage` on the selected package at the reviewed commit. Both paths use the same release store and Agent settings. Publication grants no access to the server.

A bundled Slack server and an imported server with the same account and tools should produce equivalent MCP configuration. The Driver evaluates catalog and policy support for the requested Harness, including execution mode. It identifies the selections it owns. OCC checks access and records one owner per revision. The Driver resolves each selected release into verified components. Share server identities, endpoints, tool selections and credential requirements across sources. Retain the image manifest digest for bundled files and the published digest for imports. Keep native extensions and executable requirements on compatible runtimes.

Use the deployment description to bind MCP requests to the Harness client. The Sandbox supplies approved binaries. Only the Codex adapter needs a local marketplace. Preserve the same eligibility and integrity checks when the worker replays a revision.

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
- **AC-4.** Discover bundled Slack on dedicated Codex and deploy it through the same adapter as an imported server. Verify the exact endpoint, enabled tools and credential projection. Reject changed release pins, missing credentials and unsupported approvals. Keep hosted plugin enablement independent.
- **AC-5.** Publish a direct URL and a GitHub marketplace entry. Select each release on both Harnesses. Verify that changing the URL path changes the direct import ID and that publication rejects content that differs from the preview.
