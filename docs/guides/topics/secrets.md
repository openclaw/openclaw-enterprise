# Secrets

Choose the credential by its consumer.

| Consumer                          | What to bind                                                                                                                                                                                                                                                         |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway environment variable      | A ready static [Credential Source](../../reference/configuration/secrets.md#secret-bindings) in Configuration.                                                                                                                                                       |
| Model                             | Use [Agent `harnessAuth`](../../reference/agents.md#harness-authentication). Managed Dedicated models use a Source through Credential Proxy. Embedded Kubernetes models receive a static Source directly. Some direct Harness profiles still use a Namespace Secret. |
| Backend-issued model access token | Follow the [ServiceAccount procedure](../../reference/service-accounts.md).                                                                                                                                                                                          |

The following steps apply to direct Harness Secrets. OCC returns metadata and keeps the value private.

## Create and bind a Secret

For browser management, follow [Manage Secrets in the console](../console/secrets.md).
The API procedure below supports protected-file input.

1. Wait for the Namespace to become `ready`. Use the [Kubernetes Secret Driver
   procedure](../../reference/drivers/kubernetes-secret.md#create-a-namespace-owned-secret)
   to send a value from a protected file. Retain the `sec_…` ID returned in the
   metadata.
2. Bind the ID in `harnessAuth` for an Agent in the same Namespace. Never put
   values in Configuration or a ConfigMap.
3. Confirm permissions before deployment. Assigning a Secret requires the caller
   to have `operate` on that exact Secret. Once an Agent's draft is bound to a
   Secret for model authentication, every later edit of that draft, including a
   switch to another Secret, also requires `operate` on the Secret bound now.
   Deploying also
   requires the Agent's service principal to have `operate`. The
   [driver guide](../../reference/drivers/kubernetes-secret.md#bind-a-direct-harness-secret)
   explains who can grant it. Namespace access or possession of the Secret ID
   does not grant permission to consume the value.

With transactional Native IAM, deployment can grant the Agent missing access.
For externally managed policy, an administrator must
[grant the Agent access to its model Secret](../deploy/production-agents.md#grant-the-agent-access-to-its-model-secret)
through the configured IAM authority.

## Rotate or remove a Secret

If a credential is exposed, revoke it at the provider immediately and stop
affected workloads. Updating a Secret changes storage and does not refresh a
running process. Before routine rotation, inspect the full returned `consumers`
object from `occ secret get`, including `unreadable` and `truncated`. Resolve
missing and indirect references with authorized owners. Follow the delivery
procedure before a disruptive provider action or Secret write, and record which
Agents should resume. Review drafts and deploy only those Agents. Verify the affected workflow and, where credentials can
overlap, verify use of the replacement before revoking the old credential. See
[Update and redeploy](../../reference/drivers/kubernetes-secret.md#update-and-redeploy).

There is no value history or automatic rotation. OCC refuses deletion while a
credential source, Agent draft, selected revision, pending
deployment or queued or running provisioning request references the Secret.
The `409` message can omit references. Use the
[consumer lookup](../../reference/drivers/kubernetes-secret.md#find-a-secrets-consumers)
to inspect the available references and its completeness indicators.
