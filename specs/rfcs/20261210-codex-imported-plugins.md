---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Deploy imported plugins to dedicated Codex Agents

## Decision

Extend [Namespace plugin imports](20261105-dedicated-openclaw-plugin-import.md) to dedicated Codex Agents using the OpenClaw Control Plane (OCC) Plugin Driver, `occ-plugin`. An Agent owner can select skills, remote Model Context Protocol (MCP) servers or both from a published release. A model API key authorizes inference only. The hosted `codex-plugin` Driver keeps its current configuration.

## Discover catalogs

The Plugin Driver checks the Harness and attached Credential Source metadata. The hosted Driver accepts Codex OAuth and Codex PAT Sources. OCC checks access and resolves credentials only for authenticated requests. OCC uses that decision for Create Agent and saved Agent capabilities. It preserves the owner of existing selections and checks the requested catalog before dispatch. A curated catalog can be read without a credential even when the Agent cannot use its plugins.

The Driver returns its own search results. For a combined catalog, OCC appends matching releases from the caller's Namespace to the first page after checking read access. Namespace-only searches read the release store directly. MCP tool discovery uses the single authorized release and selected server. Only OCC reads stored credentials, authorizes release access and rechecks grants. The Console decides when to prefetch. The registry resolves an imported selection against the same Namespace catalog on save and deployment, keeping the actual Harness ID.

### Future support for multiple Drivers

Today an Agent and its revision each record one Plugin Driver. To support both catalogs in one Agent configuration, use a readable alias such as `reports` as each selection key. Store the owning Driver and, for an import, its immutable release digest in the value. This allows two releases to share a name or version. Group selections by Driver during admission. Read existing revisions using their single owner. The OCC Driver supplies local packages and tool grants. The Codex Driver supplies hosted enablement and required artifact access. Compute must apply one combined Codex configuration and verify both sets of plugins after installation. In particular, failure to authenticate the hosted catalog must leave eligible local plugins usable. Running the two current installers in sequence would overwrite plugin settings.

## Select access per server

OCC checks access to the pinned release in the Agent's Namespace. When the release declares no bearer placeholder, the Driver can mark the server's slot with `publicAccess: true`. This tells the Console which choices to offer. Only the server can determine whether it accepts anonymous calls.

- Omit the server to leave it disconnected.
- Set `public: true` and list the allowed tool names to connect without credentials. When the owner selects **Load tools**, OCC calls `tools/list` on the published endpoint without credentials. The owner chooses which tools to enable. Listing tools grants no access.
- Select a matching Credential Source and allowed tools for managed access. Failure to resolve a Source or deliver credentials must stop deployment. Never retry anonymously.

## Discover tools

Use one discovery operation for imported MCP servers across Harnesses. Keep the existing `managedConnection` request field. A caller supplies a slot and a required `sourceId`. A null value requests anonymous discovery. The saved server entry retains the explicit public marker. OCC asks the Plugin Driver's `mcpToolDiscovery` method for the reviewed endpoint, passing an explicit null Source for anonymous discovery. The Driver checks the pinned server and its credential requirements in both cases. OCC rechecks access before each request and uses the same SDK session and network safeguards. Only the credentialed path resolves a token.

Discovery grants no deployment rights. Dedicated OpenClaw and Codex Agents can select public and managed servers in the same release. OpenClaw keeps its Gateway approval policies for either type of server. Codex supports explicit tool enablement only.

Reject ambiguous selections, empty tool lists and unsupported per-tool approval overrides. Recheck the pinned server declaration during deployment. A failed public request must never trigger use of an account. The Agent's existing network policy still governs access.

## Deliver a revision

On dedicated OpenClaw, the Gateway receives the tool and approval policy. The worker receives the endpoint and allowed tool names. Public connections have an explicit public marker and no credential environment variable or authorization header. They use the worker's existing network access. OpenClaw can interpret a missing tool name as an alias. Register the Gateway policy for every public server so only selected server and tool names authorize calls, even without an approval prompt. The dedicated worker still requires a Sandbox that can provision it.

The Kubernetes Compute Driver stages the reviewed skill files and selected servers together as native Codex plugins. Keep the package representation separate from its delivery mechanism so a later artifact store can replace ConfigMap delivery. When Kubernetes creates the Harness Pod, it mounts the files directly. When a Sandbox creates the Harness, Compute sends the archive inline with the workload files and the Sandbox must accept it. Neither path grants credentials.

For managed servers the Sandbox and Proxy Drivers must support credential delivery. The Sandbox Driver declares the Codex executables that its policy can authorize. OpenShell supplies the first implementation. Keep credentials out of plugin files and restrict injection to approved destinations. Reject public destinations that could receive managed credentials. A standalone Kubernetes Harness can use public servers and skills without a credential provider.

## Verification

Exercise validation, persistence and revision replay. On OpenClaw, verify public calls reach the selected server without authentication and that Gateway approval decisions apply to the selected tools. Start Codex with an API key and a mixed release. Check that skill companion files are readable, only selected tools appear, and the public endpoint receives no authorization header. Verify that missing delivery capabilities block managed access and that the hosted Driver remains unchanged.
