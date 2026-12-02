# Configure Kerberos for a dedicated Codex Agent

Use a single-cluster Kubernetes Installation. Verify [Codex sandbox execution](../deploy/codex-sandbox.md)
and NetworkPolicy enforcement on the target nodes. Configure private Gateway
routing. Keep the Codex workspace sandbox and tool network proxy enabled. Use an existing KDC and
an HTTP service that accepts the service principal `HTTP/<service IPv4>@<realm>`.
The [Platform Driver reference](../../reference/drivers/platform.md) lists
the supported placements and revocation limits.

## Configure the Installation

Build the companion from `deploy/runtime/platform-kerberos/Dockerfile`. Select
an immutable image digest. In the controller namespace, provision a Kubernetes
Secret with two files. Use a random signing key of at least 32 bytes in
`signing-key`. Put the signed binding list in `approvals.json`. Start with an
empty list. The MAC is lowercase hex HMAC-SHA256 over the UTF-8 bytes of
`JSON.stringify(bindings)`, with the exact file bytes as the key. Never put
the signing key in Installation YAML, an Agent Secret, or a workload.

Set Helm `installation.platformSecretName` to that Secret's name. Helm mounts
it read-only in the startup check, API, and worker. Add this entry to the
existing `drivers` map. Replace the addresses and image with operator-approved
values.

```yaml
platform:
  - id: tickets
    implementation: kerberos
    configuration:
      realm: EXAMPLE.TEST
      kdc: 10.20.0.10
      serviceAddress: 10.20.0.11
      servicePort: 8080
      companionImage: registry.example.org/tickets@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
      signingKeyPath: /etc/openclaw/platform/signing-key
      approvalsPath: /etc/openclaw/platform/approvals.json
```

## Bind an Agent

1. Create a dedicated Codex Agent and record its Namespace ID and Agent ID.
   Create a Namespace Secret whose value is the canonical base64 encoding of
   the binary keytab, with no line breaks. Keep the keytab separate from the
   model Secret and Gateway bindings.
2. Add an operator binding with `namespaceId`, `agentId`, `principal`,
   `secretId`, and `keytabSha256`. Compute the digest over the original binary
   bytes. Sign the complete list and replace the operator approval file.
3. Send `PATCH /namespaces/{namespaceId}/agents/{agentId}` with
   `{"platformDrivers":["tickets"]}`. Deploy the Agent. Wait for the deployment
   to succeed. Ask the Agent to contact the service with HTTP Negotiate.
   Confirm the principal in the service's authentication record.

The Driver uses its own privileged access to read the keytab. The deploying
actor and Agent need no keytab `operate` grant. Restrict ordinary Secret
bindings separately. The Harness receives only the HTTP service ticket.

If admission fails, check the Agent deployment permission, the signed binding,
and the keytab digest. If startup waits for tickets, check TCP port 88 to the KDC, the HTTP
service principal, and clock synchronization. Do not print the keytab or cache.

For withdrawal, remove the binding from the list and sign the updated list.
Revoking a keytab `operate` grant does not withdraw Platform access. Verify that the affected Harness and its Platform Secrets disappear.
For recovery, restore a valid binding, then deploy a new revision.
An old revision with a recorded withdrawal cannot start again.

## Remove the Driver

Keep `tickets` configured until cleanup succeeds. You must prevent new use
throughout this procedure. OCC does not enforce the pause.

1. Pause new deployments and Namespace changes. Wait for in-flight work to
   finish. Remove `tickets` from affected Agent drafts. Stop the Agents or
   deploy replacements without the Driver.
2. Wait for all dependent revisions to retire. Verify that their companions,
   projected keytabs, and ticket lease Secrets are gone. Keep the operator's
   source keytabs and signed approval files separate.
3. With Installation `administer`, send `POST /platform-drivers/tickets/uninstall`.
   Kerberos has no additional Namespace resources. Expect HTTP 204. If the
   request fails or the response is lost, keep the Driver configured and
   [retry cleanup](../../reference/drivers/platform.md#uninstall).
4. Remove the entry from `drivers.platform`. Roll out the configuration to
   every API and worker instance before you resume normal operations.
