# Namespace plugin releases

A Namespace or Installation administrator with `namespace:publish_plugins` can inspect and publish a package in that Namespace. OCC retains the reviewed content under an immutable digest. An Agent owner needs `namespace:read` to select a published release. See [Import a plugin](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

## Choose an import source

All requests below use `POST /namespaces/{namespaceId}/plugin-releases` as the base path. Choose one source per preview. The API requires `namespace:publish_plugins` before GitHub access or archive processing.

| Source                    | Preview input                                                 | What the publisher reviews                                                                        |
| ------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Uploaded archive          | `archiveBase64` and optional `marketplaceEntry`               | One package or a local entry in the archive.                                                      |
| Public GitHub marketplace | `repositoryUrl`, `marketplaceEntry` and the selected `commit` | A package inside the repository at a full commit SHA.                                             |
| Remote MCP server         | `mcpUrl` and optional `displayName`                           | A single fixed HTTPS endpoint. The Driver generates a stable server name from the normalized URL. |

1. For GitHub, append `/marketplace` to the base path and send a public repository URL and optional `ref`. A GitHub tree URL or a link to a supported `marketplace.json` file can supply the ref, and a file link selects only that index file. OCC resolves the branch or tag once. Choose an available entry and retain the returned commit. External package sources remain unavailable. To preview a single root package directly, omit the entry and supply a repository URL with an optional ref.
2. Append `/preview` and send the selected input. Check the skill names, server URLs and omissions. The response includes `digest`, `archiveSha256` and, for GitHub, `commit`. For an MCP URL, `archiveSha256` identifies the normalized URL and display name. The preview does not contact the MCP server, infer an authentication method or create a Connection Template.
3. Publish at the base path with the reviewed input and both hashes. For GitHub, send the commit instead of a branch or tag. OCC retrieves the pinned archive again and verifies the reviewed bytes and content. A mismatch requires a new preview. Deployment reads the retained release without contacting GitHub.

OCC streams public GitHub archives from `codeload.github.com` without credentials or redirects. Each download is limited to 64 MiB compressed, 128 MiB expanded and 16,384 entries. Listing reads the index and package metadata. For a selected entry, OCC builds a deterministic archive from the index and the selected package. Its `archiveSha256` covers that archive. The usual package limits still apply, including 16 MiB compressed and 32 MiB expanded. For private or larger repositories, upload the resolved plugin as an archive. Keep credentials out of URLs. A direct MCP URL cannot include a query or fragment.

## Package contents

Upload an Agent Plugins, Claude or Codex package, or select one named marketplace entry whose files are in the archive. The preview lists skill names, fixed HTTPS Streamable HTTP MCP servers and excluded declarations. OCC excludes hooks, commands, provider-specific agents and local MCP launch commands. Import never runs package code. Unsafe archive paths and package size limits apply to the entire upload. A package can declare up to 4,096 MCP servers across its descriptors. Publication requires at least one supported declaration.

For Codex, include `.codex-plugin/plugin.json`. A selected entry in `.agents/plugins/marketplace.json` must use a local source. Its name must match the Codex manifest. If the package has a portable `plugin.json`, OCC reads only the Agent Plugins declarations.

Codex packages use `skills/` and `.mcp.json` by default. The manifest can specify other package-relative paths in `skills` and `mcpServers`. Each skill needs a `SKILL.md` with a description. OCC rejects executable files, invalid UTF-8 and NUL bytes in Codex skills. Each supporting file can contain up to 256 KiB. OCC preserves its path relative to `SKILL.md`. The preview excludes servers with unsupported settings, including `oauth` or `oauth_resource`.

A published release retains `SKILL.md`, supporting files, and executable modes. The release also retains the exact manifest name and endpoint of each supported hosted MCP server. An Agent draft selects the release by digest. Repacked archives with the same release digest cannot replace the original published archive. When Namespace deletion reaches its terminal transaction after every Agent is gone, OCC removes retained release archives before marking the Namespace deleted.

## Release selection

The Agent selects a published digest. Direct URL import requires the OpenClaw Plugin Driver and creates a Namespace release.
Agent-owned MCP instances remain a [separate proposal](../../specs/rfcs/20261125-agent-owned-mcp.md).

Use Kubernetes Compute with a dedicated OpenClaw or Codex Agent and
the `occ-plugin` Driver. Select `occ-import:<digest>` in the Agent draft. OCC resolves the
release in the Agent's Namespace. A new publication does not change a running
Agent. Select its digest and deploy a new Agent revision to change the files or
server descriptors. Removing a release takes effect on the next deployment.

## Skill selection

On dedicated Codex, browse the [Namespace catalog](drivers/plugin.md#package-import) and select a release with `{"enabled": true}`. The release must
include at least one skill. Every skill must contain `SKILL.md` and only
non-executable UTF-8 files without NUL bytes. Each supporting file can contain
up to 256 KiB. OCC rejects conflicting skill names across enabled releases.
A mixed release contributes its skills only. Codex rejects imported server
bindings and tool overrides. No hosted plugin account is required for these
skills. A model credential is still required. The Gateway can load these files
with only `occ-plugin` installed. Native Codex plugins use `codex-plugin` separately.
An Agent cannot mix the two catalogs, even if some selections are disabled.

The Gateway registers the reconstructed directory in `skills.load.extraDirs`.
Companion reads use `skills_read` with the skill name and relative path, subject
to the Gateway tool policy and the Harness’s result limits. The Harness Pod
receives no additional skill mount.

Compute supplies the selected skill files to the Gateway as read-only content.
The release digest identifies those files. The Gateway still uses native skill
precedence. A same-name skill in the writable workspace can replace the imported
skill for a turn. Managed mode does not block native skill installs. Restrict
workspace and native administration access if the skill source matters. Avoid
same-name workspace skills. Do not use this feature where only an approved
source may execute.

## Hosted MCP servers

Dedicated OpenClaw can enable servers from an imported release. Each server has a fixed HTTPS URL. Register an approved
[Connection Template](connection-templates.md) and select a compatible
[Credential Source](credential-sources.md) in the Agent's Namespace.
A Static Template must permit POST to the server path. An OAuth Template
uses MCP discovery. Its server URL must match the published endpoint exactly.
The protected resource must have the same HTTPS origin as the server. Its path
can be the server path or any parent path, including `/`. For example, a
resource at `/team` covers `/team/mcp` but does not cover `/teammate/mcp`.
The resource URL cannot contain credentials or a fragment. OAuth discovery and
authenticated tool discovery require DNS names that resolve only to public
addresses.
Publication neither creates credentials nor grants access to them.

For API clients, use the digest from the preview and the server name from the
manifest. Replace the example digest, Source ID and tool names with the actual
values. A release with only skills needs only `enabled: true`.

```json
{
  "plugins": {
    "occ-import:<digest>": {
      "enabled": true,
      "driverPolicy": {
        "releaseSha256": "<digest>",
        "servers": {
          "reports": {
            "sourceId": "<source-id>",
            "toolNames": ["read_report", "publish_report"],
            "tools": { "publish_report": { "approval": "all_actions" } }
          }
        }
      }
    }
  }
}
```

Omit a server to leave it disconnected. Use separate server entries to bind
different accounts and tool lists. A tool override applies only to a selected
name. The example asks for human approval on each native `publish_report` call.

OCC checks the selected account and permitted tools at deployment. OpenShell
enforces the selected upstream names when it supplies the credential. Native
calls can require human approval. A script using the same credential can still
call an enabled tool without a Gateway review. For prompt limits, see
[managed MCP approval](drivers/openclaw-plugin.md#limits).

Changing a release or removing a server from the draft leaves the running
revision in place. To end access immediately, [withdraw the Source binding](credential-sources/withdrawal.md).

## Request limits

Each API replica permits 20 preview or publication requests in a burst. The shared budget replenishes one request every three seconds. On HTTP 429, wait for `Retry-After`.
