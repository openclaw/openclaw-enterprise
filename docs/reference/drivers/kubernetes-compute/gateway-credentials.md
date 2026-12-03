# Gateway startup credentials

Kubernetes Compute delivers ready static Credential Sources to dedicated Gateways, including Slack credentials. Bind each Source explicitly in the same Namespace through [Configuration secret bindings](../../configuration/secrets.md#secret-bindings). Use OCC TokenService or the [OpenShell development preview](#openshell-development-preview).

## Revision copy

The Worker checks the deploying actor's and Agent service principal's exact grants and the revision's selected owner before and after reading TokenService. Compute receives the value and owner version in memory. It creates `gateway-secrets-<agent-hash>-<revision-hash>` in the Gateway Pod namespace, stores values in Kubernetes Secret `data`, and records Source versions by environment destination in the private `openclaw.dev/gateway-source-versions` annotation. The Gateway Deployment uses `env[].valueFrom.secretKeyRef`. The Configuration and Pod template contain no value; base64 encoding is not encryption. Namespace workload managers can mount the Secret and are trusted with its contents.

Compute rejects a resolved value above 65,536 bytes or a combined staged value size above 1 MiB before writing the Secret.

A replacement Pod for a running revision reuses that revision's staged Secret. A new managed revision reads the current Source into a separate Secret. An unlaunched retry replaces values and versions together. Compute checks current authorization immediately before each Gateway launch operation. Canonical Namespace Secrets remain direct references.

On stop, retirement, or abandonment, Compute waits for the revision's Gateway Pods to stop, then deletes its staged Secret. Failed deletion can leave a copy until cleanup succeeds. Cleanup does not delete owner material or another revision's Secret. Withdrawal cannot erase an existing process environment; see [Source withdrawal](../../credential-sources/withdrawal.md).

## OpenShell development preview

Use a **development Installation** with Kubernetes Compute, the bundled OpenShell Sandbox and Credential Proxy, and [OpenShell custody](../../credential-sources/openshell.md#configure-the-installation). The stock Helm chart runs the API and Worker in production mode, which rejects OpenShell as TokenService. Its `backend.openshell.clientSecretName` mount supplies only the management client files.

The Provider keeps the original value. Management access is sufficient for native Sandbox attachment. The API needs operator access for Slack validation and directory lookup. The Worker needs it to read explicitly bound Sources for Compute.

**The operator certificate grants administrative access across OpenShell Workspaces.** Keep the key in the API and Worker. OpenShell looks up Providers by name, so keep exclusive control of Workspace names and never reuse them.

### Configure both development processes

First, enable both management and operator mTLS on the OpenShell gateway. In the [OpenShell 0.1.11 Helm values](https://github.com/NVIDIA/OpenShell/blob/v0.1.11/deploy/helm/openshell/README.md#L592-L600), keep the dotted key as one literal name.

```yaml
gatewayConfig:
  "openshell.gateway.mtls_auth":
    enabled: true
    operator_enabled: true
```

Keep `enabled: true` so management calls still work. Without `operator_enabled: true`, OpenShell can deny `GetProviderCredentials` even when the API and Worker have the operator certificate.

Then configure both OCC processes. Use a trusted client certificate with client authentication usage and the exact `OU=operator`. Make the CA, management credentials and separate operator pair readable at absolute paths in both processes. For containers, mount the files read-only.

In the Installation startup YAML, edit the existing Backend and select its TokenService. The fragment below assumes management mTLS. Keep your other Driver settings, Backend ID and Sandbox Driver ID. Use one fixed HTTPS endpoint reachable from both processes.

```yaml
drivers:
  token_service: { id: openshell, configuration: {} }
backend:
  - id: openshell
    type: openshell
    drivers: { sandbox: openshell-sandbox, token_service: openshell }
    configuration:
      endpoint: https://openshell.example.org:8080
      rootCertificatePath: /etc/openclaw/openshell/ca.crt
      auth:
        mode: mtls
        certificatePath: /etc/openclaw/openshell/tls.crt
        privateKeyPath: /etc/openclaw/openshell/tls.key
      operatorTls:
        certificatePath: /etc/openclaw/operator/tls.crt
        privateKeyPath: /etc/openclaw/operator/tls.key
```

Set `OCC_DATABASE_URL` in both processes to the same initialized Installation database using the application role. Keep your [development settings](../../settings/development.md), including API authentication. For a host API, bind `OCC_HOST` to loopback. From the checkout root, start each process in its own shell with the same `OCC_CONFIG_PATH`.

```sh
# API
NODE_ENV=development OCC_CONFIG_PATH=/etc/openclaw/installation.yaml pnpm start:controller

# Worker
NODE_ENV=development OCC_CONFIG_PATH=/etc/openclaw/installation.yaml pnpm start:worker
```

Restart both after changing the [Backend](../../backends.md#openshell-gateway) or rotating the certificates. Keep management access to `GetGatewayInfo`, `GetWorkspace`, `GetProviderProfile` and `GetProvider`. TokenService checks the store, Workspace, Provider and version before and after each read. For this read, TokenService uses the operator connection only for `GetProviderCredentials`.

OCC requires `operate` on the exact Source. Missing operator access, a failed read or an identity change blocks export. To verify delivery, bind a ready static Source enrolled with this owner, deploy a dedicated Agent and exercise the Gateway feature that uses it. A successful Slack directory lookup checks only the API path. This setting leaves Envoy delivery and model authentication unchanged.
