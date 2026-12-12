# Managed native configuration

This page is part of the [Kubernetes storage and credentials](storage-and-credentials.md) reference.

[Public channel callbacks](../channel.md#callback-ingress) require
managed mode. Those Gateways always start from the read-only revision snapshot.
The following copy rules apply to other Gateways.

With [Gateway managed mode](../../agent-native-admin.md#gateway-managed-mode) off,
Kubernetes gives the Gateway a writable copy of its native configuration.
With managed mode on, Kubernetes creates that copy only when the deployment uses
runtime Gateway images and private `gatewayRouting`, and the saved Configuration
meets the following native admin requirements.

- Trusted-proxy authentication accepts `x-occ-identity: occ-workspace-files`
  with `operator.admin` identity scopes.
- `controlUi.enabled` is true and `controlUi.allowedOrigins` is nonempty.
- Dangerous device-auth disabling and host-header origin fallback are disabled.

For those gateways, the managed ConfigMap remains read-only at
`/etc/openclaw-managed/openclaw.json`. The nonroot init container copies it to
`/home/node/.openclaw/openclaw.json` on the Pod-local `emptyDir`, and
`OPENCLAW_CONFIG_PATH` points to that writable copy. Other managed Gateways read the ConfigMap directly at
`/etc/openclaw/openclaw.json`.

Native edits change only the copy; Pod replacement or Agent redeployment
restores the managed snapshot, while the persistent gateway and workspace claims
retain their data. Pod-local provenance records Agent revision ID, snapshot hash and
generated bridges; only matches with the managed baseline are rebuilt.
Peer recovery and same-Pod restarts retain unrelated edits; conflicting bridge
edits remain refused. Pod replacement clears copy/provenance.
Edits stay outside OCE Configuration and AgentRevisions; see
the [native admin feature boundary](../../agent-native-admin.md#native-authority-and-drift)
and [deployment procedure](../../../guides/deploy/native-admin.md).

## Configuration OpenClaw refuses at startup

When an embedded or dedicated Gateway starts, OpenClaw checks every setting. This
includes the `config` of each plugin entry, even a disabled or denied plugin,
against that plugin's schema. One failure stops the Gateway. When the Gateway
exits before it first serves, its wrapper runs `openclaw config validate`. If that
reports the configuration invalid, the wrapper holds the failed check
`gateway-config` (code `UNAVAILABLE`) instead of restarting, and the worker fails
the deployment with `RUNTIME_STARTUP_FAILED` within seconds.

Read the first startup error in the Gateway log before changing settings.
The wrapper can suggest editing the Agent's Configuration even when the runtime
cannot open a newer database schema.

- If a setting is invalid, the wrapper lists up to five setting paths, without
  their values, and includes schema messages when available. Fix or remove the
  offending settings, then deploy a new version.
- If OpenClaw reports a newer database schema, keep the data and
  [choose a compatible runtime](../../../guides/deploy/upgrade-dispositions.md#compare-gateway-schema-versions).
  Editing settings cannot change the schema. Restoring an older backup discards
  later writes.

A dedicated Gateway also validates its configuration before OpenClaw starts.
When validation names invalid settings, a [Gateway tool policy](../../configuration.md#gateway-tool-policy)
issue triggers `gateway-tool-policy`. Settings outside that policy trigger
`gateway-config` if no policy setting failed. A newer database can also stop
startup at `gateway-tool-policy` without identifying an invalid setting.

Configuration save refuses some of these values before a Gateway exists. One is
a `utilityModel`, under `agents.defaults` or an Agent entry, that is not text or
an object with only `primary` and `fallbacks`: the message names `""`, which
turns off utility model calls. A Configuration saved before that check still
reaches this startup check.

## Custom Codex provider capabilities

`runtime.modelProvider.supportsStandaloneWebSearch` defaults to false. Set it to true
only when the explicit `runtime.modelProvider.baseUrl` supports Codex's standalone
web-search protocol. True without that endpoint or a nonboolean value is rejected.

For dedicated Codex API-key authentication, OCE writes
`supports_standalone_web_search = true` under the existing custom provider in
Codex's user configuration. Account logins and other Harnesses ignore this declaration. Protected `providerTools: none`
still disables web search. The option does not grant network access or validate
endpoint support. Deploy a new Agent revision to apply a changed declaration.
