# Dedicated Pi Harness

Dedicated Pi runs the [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
in a separate Harness Pod for each AgentRevision. The gateway stays the Agent's
front door: it keeps the session, and it sends each turn to Pi. Pi calls the
model and runs its own tools in the Agent workspace. The model key is only on
the Harness Pod.

The support is experimental. It is for Kubernetes Compute only, with
[development mode](agents/deployment.md#development-mode) and no Sandbox Driver.
The runtime path is in the [Dedicated Pi flow](../flows/dedicated-pi-harness.md).

## Select Pi

Set `agentRuntime.id` to `pi` for an `openai/<model>` model, and deploy the Agent
with `executionMode` `dedicated`:

```json
{
  "agents": {
    "defaults": {
      "model": "openai/<model>",
      "models": { "openai/<model>": { "agentRuntime": { "id": "pi" } } }
    }
  },
  "models": {
    "providers": { "openai": { "models": [{ "id": "<model>" }] } }
  }
}
```

The Installation model provider supplies the endpoint and the protocol,
`openai-responses` or `openai-completions`. Bind one static API key Source with
`harnessAuth.method` `credential_source`. Deploy with `"development": true`.

## Select Pi in the Console

In **Create Agent**, choose the **OpenAI** provider, enter the model, and select
**Pi (Experimental)** as the Harness. The Console shows Pi only on an installation
without a Sandbox Driver that delivers model keys directly, and only with the
built-in OpenAI provider: a saved Model Provider uses Template Sources, which Pi
cannot read. Pi fixes Dedicated execution. Use a new or saved API key Source.

The Configuration's `models.providers.openai` row names the endpoint Pi calls.
For an OpenAI-compatible endpoint, set its `baseUrl` and `api` in the
Configuration JSON before you create the Agent.

## Admission

OCC and Kubernetes Compute refuse a Pi deployment before any Pod starts when:

- The execution mode is `embedded`.
- A Sandbox Driver is selected.
- `agentRuntime.id` `pi` selects a model outside the `openai` provider.
- The binding is not direct delivery of a static API key Source. A Codex PAT,
  a Connection Template, a Source preset and a Credential Proxy are refused.
- The Configuration sets `plugins.entries.acpx`. Kubernetes Compute owns that
  entry, because its agent command runs in the gateway Pod.
- The Kubernetes Compute configuration sets `executionCluster`.

## Runtime boundaries

| Item        | Behavior                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packages    | The runtime image has Pi, `pi-acp` and the acpx plugin at `/opt/oce/pi-harness`, pinned by a lockfile. No Pod installs packages.                                             |
| Gateway     | Loads acpx only on a Dedicated Pi gateway. Holds no model credential.                                                                                                        |
| Transport   | The gateway relay opens a WebSocket to the Harness Service with the per-Agent capability token. The Pi listener checks the token before it starts `pi-acp`.                  |
| Network     | The same NetworkPolicies as Dedicated Codex: only this Agent's gateway reaches the Harness, and only the Harness has model egress.                                           |
| Workspace   | The Harness Pod runs the OpenClaw workspace node beside Pi. Pi's tools and the gateway's file tools use the same workspace volume.                                           |
| Sessions    | Pi transcripts persist on the workspace volume. A replaced Harness Pod continues the conversation.                                                                           |
| Pi settings | The listener writes Pi's `models.json` and `settings.json` at each start. Project trust is `never`, so a repository's `.pi` extensions, settings and MCP servers do not run. |

## Limits

- Pi does not receive OpenClaw tools. `pi-acp` 0.0.36 does not accept HTTP MCP
  servers. Pi uses its own `read`, `bash`, `edit` and `write` tools.
- Pi cannot enforce OpenClaw tool restrictions, such as `tools.fs.workspaceOnly`
  or tool deny lists. The gateway refuses each turn under such a restriction.
- Session catalog browsing and session fork are not available.
- After a Harness Pod replacement, the gateway refuses turns until the new
  workspace node connects. Retry the turn after the node reconnects.
- The acpx plugin is version 2026.12.8. The gateway reports it as unverified
  because it loads from a path. It is not the version of the pinned OpenClaw
  source until that release passes the dependency release-age wait.

## Verification

The [harness topology suite](../testing/kubernetes.md#run-the-real-runtime-suite-directly)
includes a Dedicated Pi case. It deploys through the API and runs a real model
turn. It checks that only the Harness Pod has the model key, that `tini` runs
as PID 1, and that the listener refuses a caller without the token.

## Troubleshooting

| Symptom                                               | Check                                                                    | Recovery                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Chat returns `ACP_TURN_FAILED` with a provider status | Read the Harness Pod log. A provider status such as `503` comes from Pi. | Fix the provider or select a model that answers, then deploy again.         |
| Chat returns `WorkspaceAccessUnavailableError`        | The gateway log reports `node not connected`.                            | Wait until the workspace node connects, then retry.                         |
| Chat returns `internal error` at once                 | The gateway log reports `AgentHarnessPreflightError: Pi cannot block`.   | Remove the OpenClaw tool restriction, or select a Harness that enforces it. |
