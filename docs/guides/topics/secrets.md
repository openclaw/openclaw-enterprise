# Credentials

Open [Credentials in the Console](../console/secrets.md) and select a Namespace.
Choose a Source for each consumer.

- **Model access.** Select a Source in the Agent Namespace with
  [`harnessAuth`](../../reference/agents.md#harness-authentication). Credential Proxy can
  supply it to approved requests. If Agent code can read the key, use a static Source and [development mode](../../reference/settings.md#allow-agent-tools-to-read-credentials-in-a-test-installation).
- **Gateway environment variables.** Bind a ready static Source in
  [Configuration](../../reference/configuration/secrets.md#secret-bindings).
- **Plugin connections.** See the [Source binding reference](../../reference/credential-sources.md#bind-a-source-to-an-agent).
- **Backend-issued model access tokens.** Follow the
  [ServiceAccount procedure](../../reference/service-accounts.md).

## Bind a Credential Source

In a ready Namespace, [register a Source](../../reference/credential-sources.md#register-a-source)
or select an existing one. Bind its ID to the consumer. Keep the value out of
Configuration files and ConfigMaps.

The deployer and Agent each need `operate` on that Source. See
[who grants access](../deploy/production-agents.md#grant-the-agent-access-to-its-model-source).

## Replace or remove a credential

If a credential is exposed, revoke it at the provider immediately and stop
affected workloads. For routine rotation, [update the Source](../../reference/credential-sources/managed-static.md#update-a-source).
Redeploy each Agent that receives a copy at startup. Verify the replacement
before retiring the previous key if the provider supports overlap.

To [delete a Source](../../reference/credential-sources/managed-static.md#delete-a-source),
first remove references and retire affected deployments. If OCC reports a
conflict, check the remaining references with their owners.
