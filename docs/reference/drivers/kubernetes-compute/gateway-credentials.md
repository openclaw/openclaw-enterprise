# Gateway startup credentials

Kubernetes Compute delivers ready static Credential Sources to Gateway containers. Channels such as Slack require dedicated execution. Bind each Source explicitly in the same Namespace through [Configuration secret bindings](../../configuration/secrets.md#secret-bindings). Use OCC TokenService or [OpenShell TokenService](#openshell-operator-access).

## Embedded OpenClaw

Select [Development mode](../../agents/deployment.md#development-mode) each
time you deploy an Embedded Agent. The Gateway, Harness and tools share a Pod
and can read its credentials. Select a ready static model Source
in [Harness authentication](../../harness-execution.md#harness-authentication).
Use Configuration bindings for other Gateway settings such as webhook tokens.
OCC rejects renewable credentials before it queues deployment. A startup copy
cannot track OAuth refresh or GitHub App token renewal.

## Revision copy

The Worker checks the deploying actor's and Agent service principal's exact grants and the revision's selected owner before and after reading TokenService. Compute receives the value and owner version in memory. It creates `gateway-secrets-<agent-hash>-<revision-hash>` in the Gateway Pod namespace, stores values in Kubernetes Secret `data`, and records Source versions by environment destination in the private `openclaw.dev/gateway-source-versions` annotation. The Gateway Deployment uses `env[].valueFrom.secretKeyRef`. The Configuration and Pod template contain no value; base64 encoding is not encryption. Namespace workload managers can mount the Secret and are trusted with its contents.

Compute rejects a resolved value above 65,536 bytes or a combined staged value size above 1 MiB before writing the Secret.

A replacement Pod for a running revision reuses that revision's staged Secret. A new managed revision reads the current Source into a separate Secret. An unlaunched retry replaces values and versions together. Compute checks current authorization immediately before each Gateway launch operation.

On stop, retirement, or abandonment, Compute waits for the revision's Gateway Pods to stop, then deletes its staged Secret. Failed deletion can leave a copy until cleanup succeeds. Cleanup does not delete owner material or another revision's Secret. Withdrawal cannot erase an existing process environment; see [Source withdrawal](../../credential-sources/withdrawal.md).

## OpenShell operator access

With [OpenShell TokenService](../../credential-sources/openshell.md#configure-the-installation),
the Worker reads the bound Provider for Compute. The original stays in OpenShell.
Keep the operator key in the control plane. Native Sandbox attachment uses
management access and requires the paired OpenShell Credential Proxy.

Enable management and operator mTLS on the OpenShell gateway. In the
[OpenShell 0.1.11 Helm values](https://github.com/NVIDIA/OpenShell/blob/v0.1.11/deploy/helm/openshell/README.md#L592-L600),
keep the dotted key as one literal name.

```yaml
gatewayConfig:
  "openshell.gateway.mtls_auth":
    enabled: true
    operator_enabled: true
```

Keep `enabled: true` so management calls still work. OpenShell can deny
`GetProviderCredentials` if operator authentication is off. Supply an
operator certificate from a trusted issuer. The default OpenShell certificate
Job supplies only a management client certificate.

### Configure Helm

Follow the [OpenShell credential setup](../../credential-sources/openshell.md#supply-the-gateway-credentials)
to set `backend.openshell.operatorSecretName` and the matching Backend
`operatorTls` paths. If only the Worker needs operator access, set
`backend.openshell.operatorWorkerOnly: true`. Leave it false if the API must
also read Providers, for example to validate Slack credentials or search the
directory. Without operator configuration, OCC refuses OpenShell startup
bindings before admitting a revision.

OpenShell checks the certificate when OCC reads the Provider. Keep Workspace
Secret reveal disabled unless another feature needs it. See the
[remaining Sandbox qualification work](../openshell-sandbox.md#remaining-qualification-work).

### Configure both development processes

For local development, supply the same Backend settings and make the CA,
management credentials readable in each process. Supply the operator files
to the Worker and to the API only if it needs to read values.
Mount keys read-only in containers.

Set `OCC_DATABASE_URL` in both processes to the same initialized Installation database using the application role. Keep your [development settings](../../settings/development.md), including API authentication. For a host API, bind `OCC_HOST` to loopback. From the checkout root, start each process in its own shell with the same `OCC_CONFIG_PATH`.

```sh
# API
NODE_ENV=development OCC_CONFIG_PATH=/etc/openclaw/installation.yaml pnpm start:controller

# Worker
NODE_ENV=development OCC_CONFIG_PATH=/etc/openclaw/installation.yaml pnpm start:worker
```

### Verify delivery

Management access must allow `GetGatewayInfo`, `GetWorkspace`, `GetProviderProfile` and `GetProvider`.
TokenService checks the store, Workspace, Provider and version before and after
each read. It uses the operator connection for `GetProviderCredentials`.

Bind a ready static Source and deploy the Agent. For an Embedded model, send
a message and verify a model response. For a Dedicated Gateway, exercise the
feature that uses the binding. Model-backed Gateway features such as session
titles, conversation labels, and Activity recaps do not work on a Dedicated
Gateway: the [Harness authentication
binding](../../security/runtime-isolation.md#temporary-runtime-credential-exceptions)
delivers no model credential to it, and it has no model egress. Delivery
verification covers the binding's own feature, not model-backed ones. OCC
checks `operate` on the exact Source.
If export fails, check the reader's mount and authentication. OCC refuses
a failed read or an identity change. [Upstream channel proxy authentication](../../agents/network-proxy.md)
and model authentication keep their own delivery rules.
