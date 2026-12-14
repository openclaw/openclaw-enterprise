---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Save the plugin release and MCP tools an Agent owner selects

An Agent owner can add a skill without an account. The [original selection format](20261210-codex-imported-plugins.md) ties the release digest to connection settings, so that skill can lack a pin. The Console also translates public access between discovery and save and must keep two collections of tool names in sync.

## Interface changes

- **API.** The Agent catalog returns `releaseSha256` for bundled and published releases. To enable a release, copy its digest to the selection alongside `enabled`. The [picker](../../apps/controller/src/console/agents/plugin-fields.mts) must wait for the digest before it enables a saved selection. Removing the last account keeps the pin. The [Plugin Driver](../../apps/controller/src/drivers/plugin/managed-catalog.ts) rejects missing or stale pins on enabled releases. Select the current release to update the pin.
- **Driver settings.** For each connected Model Context Protocol (MCP) server in `driverPolicy.servers`, save the same required `sourceId` used for discovery. Use null for permitted public access or a Credential Source ID for a managed connection. Omit the server to disconnect. The keys of `tools` enable exact names. An empty value object uses the default policy. For example, `{"sourceId":null,"tools":{"read":{},"write":{"approval":"all_actions"}}}` requests approval for writes on OpenClaw. An empty map permits draft account setup. Deployment of an MCP-only release requires at least one enabled tool.
- **Deployment.** After the [Plugin Driver](../../packages/contracts/src/drivers/plugin/index.ts) validates the draft, its optional [`revisionSelections` method](20261214-active-plugin-revisions.md) can omit servers without selected tools. This keeps an idle account available for discovery without granting credentials to a worker. The revision retains the selected skills and release pin.
- **IAM.** Permissions and Source grants stay unchanged. A failed managed connection cannot fall back to anonymous access.
- **Storage.** Keep the existing Agent settings and revision storage. Recreate development selections that use `public`, `toolNames`, a digest inside `driverPolicy` or an enabled release without a pin. Hosted Codex plugins stay unchanged.

## Simplifications and alternatives

Retaining the old fields would require callers to reconcile two tool lists and special-case credential-free selections. The proposed format lets one key control both tool enablement and any override. The release pin belongs to the selection because it applies even without a connection.

## Acceptance Criteria and delivery

With Agent edit access and a published release, verify each change through the [Agent workflow](../../docs/flows/agent-plugins.md).

- **AC-1.** [#8713](https://github.com/openclaw/openclaw-enterprise/pull/8713) saves the discovery access choice. Reopen a public server and verify that it keeps `sourceId: null`. Verify that a private server rejects the same choice.
- **AC-2.** [#8715](https://github.com/openclaw/openclaw-enterprise/pull/8715) combines tools and approvals. Disable a tool, save and reopen. Its override must disappear and the other selections must remain. With [#8585](https://github.com/openclaw/openclaw-enterprise/pull/8585), deploy a mixed release after disabling the last tool. Verify that the revision retains its skills and omits the idle server.
- **AC-3.** [#8718](https://github.com/openclaw/openclaw-enterprise/pull/8718) pins the release. Save an enabled skill without credentials. Missing and stale digests must leave the draft unchanged. The catalog digest must succeed.
