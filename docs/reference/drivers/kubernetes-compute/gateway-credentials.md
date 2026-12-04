# Gateway startup credentials

Kubernetes Compute delivers ready static Credential Sources to dedicated Gateways, including Slack credentials. Bind each Source explicitly in the same Namespace through [Configuration secret bindings](../../configuration/secrets.md#secret-bindings). Use OCC TokenService or [OpenShell TokenService](#openshell-operator-access).

## Revision copy

The Worker checks the deploying actor's and Agent service principal's exact grants and the revision's selected owner before and after reading TokenService. Compute receives the value and owner version in memory. It creates `gateway-secrets-<agent-hash>-<revision-hash>` in the Gateway Pod namespace, stores values in Kubernetes Secret `data`, and records Source versions by environment destination in the private `openclaw.dev/gateway-source-versions` annotation. The Gateway Deployment uses `env[].valueFrom.secretKeyRef`. The Configuration and Pod template contain no value; base64 encoding is not encryption. Namespace workload managers can mount the Secret and are trusted with its contents.

Compute rejects a resolved value above 65,536 bytes or a combined staged value size above 1 MiB before writing the Secret.

A replacement Pod for a running revision reuses that revision's staged Secret. A new managed revision reads the current Source into a separate Secret. An unlaunched retry replaces values and versions together. Compute checks current authorization immediately before each Gateway launch operation. Canonical Namespace Secrets remain direct references.

On stop, retirement, or abandonment, Compute waits for the revision's Gateway Pods to stop, then deletes its staged Secret. Failed deletion can leave a copy until cleanup succeeds. Cleanup does not delete owner material or another revision's Secret. Withdrawal cannot erase an existing process environment; see [Source withdrawal](../../credential-sources/withdrawal.md).

## OpenShell operator access

Use the [OpenShell TokenService](../../credential-sources/openshell.md#configure-the-installation)
with Kubernetes Compute and the paired OpenShell Sandbox and Credential Proxy.
The Provider keeps the original value. Attaching it to a Sandbox needs only
management access.

**An operator can administer multiple OpenShell Workspaces.** Give each
process its own operator certificate only if it needs to read credentials.
Keep both private keys in the control plane. OpenShell looks up Providers by
name, so keep exclusive control of Workspace names and never reuse them.

First, enable both management and operator mTLS on the OpenShell gateway. In the [OpenShell 0.1.11 Helm values](https://github.com/NVIDIA/OpenShell/blob/v0.1.11/deploy/helm/openshell/README.md#L592-L600), keep the dotted key as one literal name.

```yaml
gatewayConfig:
  "openshell.gateway.mtls_auth":
    enabled: true
    operator_enabled: true
```

Keep `enabled: true` so management calls still work. Without `operator_enabled: true`, OpenShell can deny `GetProviderCredentials` even when the API and Worker have the operator certificate.

Issue trusted client certificates with client authentication usage and
`OU=operator`. Reading a Provider credential does not require enabling
Workspace Secret reveal.

### Configure Helm

Set the following values to distinct existing Secrets in the release namespace.
This example enables both Slack setup and Gateway delivery.

```yaml
backend:
  openshell:
    clientSecretName: gateway-management
    operatorSecretName: gateway-api-operator
    workerOperatorSecretName: gateway-worker-operator
```

- The API uses its operator key for Slack validation and directory lookup.
  A successful lookup verifies only the API's access.
- The Worker uses its operator key to read each explicitly bound Source.
  The Worker mount is off by default. With only the API mount, OCC refuses
  Gateway delivery before it admits a revision.
- A Worker key alone supports direct Gateway delivery, such as a webhook
  token. Slack setup needs both keys because the API also validates tokens.

Set the [Backend paths](../../credential-sources/openshell.md#supply-the-gateway-credentials)
in the shared Installation file. Helm mounts each process's own key at the
same path. Startup checks the configured paths. OpenShell checks the certificate
when OCC reads the Provider. See the [remaining Sandbox qualification work](../openshell-sandbox.md#remaining-qualification-work).

### Configure both development processes

For local development, supply the same Backend settings and make the CA,
management credentials and applicable operator files readable in each process.
Mount keys read-only in containers.

Set `OCC_DATABASE_URL` in both processes to the same initialized Installation database using the application role. Keep your [development settings](../../settings/development.md), including API authentication. For a host API, bind `OCC_HOST` to loopback. From the checkout root, start each process in its own shell with the same `OCC_CONFIG_PATH`.

```sh
# API
NODE_ENV=development OCC_CONFIG_PATH=/etc/openclaw/installation.yaml pnpm start:controller

# Worker
NODE_ENV=development OCC_CONFIG_PATH=/etc/openclaw/installation.yaml pnpm start:worker
```

### Verify delivery

Restart each affected process after rotating its certificate. Management access
must allow `GetGatewayInfo`, `GetWorkspace`, `GetProviderProfile` and `GetProvider`.
TokenService checks the store, Workspace, Provider and version before and after
each read. It uses the operator connection for `GetProviderCredentials`.

Bind a ready static Source, deploy a dedicated Agent and exercise the Gateway
feature that uses it. OCC checks `operate` on the exact Source. If export fails,
check the Worker mount and operator authentication. OCC refuses a failed read
or an identity change. Envoy and model authentication keep their own delivery
rules.
