# Gateway startup credentials

Kubernetes Compute delivers ready static Credential Sources to dedicated Gateways, including Slack credentials. Bind each Source explicitly in the same Namespace through [Configuration secret bindings](../../configuration/secrets.md#secret-bindings). Use OCC TokenService or the [OpenShell development preview](#openshell-development-preview).

## Revision copy

The Worker checks the deploying actor's and Agent service principal's exact grants and the revision's selected owner before and after reading TokenService. Compute receives the value and owner version in memory. It creates `gateway-secrets-<agent-hash>-<revision-hash>` in the Gateway Pod namespace, stores values in Kubernetes Secret `data`, and records Source versions by environment destination in the private `openclaw.dev/gateway-source-versions` annotation. The Gateway Deployment uses `env[].valueFrom.secretKeyRef`. The Configuration and Pod template contain no value; base64 encoding is not encryption. Namespace workload managers can mount the Secret and are trusted with its contents.

Compute rejects a resolved value above 65,536 bytes or a combined staged value size above 1 MiB before writing the Secret.

A replacement Pod for a running revision reuses that revision's staged Secret. A new managed revision reads the current Source into a separate Secret. An unlaunched retry replaces values and versions together. Compute checks current authorization immediately before each Gateway launch operation. Canonical Namespace Secrets remain direct references.

On stop, retirement, or abandonment, Compute waits for the revision's Gateway Pods to stop, then deletes its staged Secret. Failed deletion can leave a copy until cleanup succeeds. Cleanup does not delete owner material or another revision's Secret. Withdrawal cannot erase an existing process environment; see [Source withdrawal](../../credential-sources/withdrawal.md).

## OpenShell development preview

The [OpenShell Provider](../../credential-sources/managed-static.md#preview-openshell-custody) keeps the original value. Management access is sufficient to attach it to a Sandbox. Two callers need separate operator mTLS on the same fixed HTTPS endpoint.

- The API reads Slack credentials for validation and the selected bot token for directory lookup.
- Worker reads the Sources bound to the Gateway revision.

**The operator certificate grants administrative access across OpenShell Workspaces.** Mount the certificate and private key only in the API and Worker. Keep exclusive control of Workspace names and never reuse them. OpenShell selects Providers by name when it reads credentials.

1. Enable operator authentication on the OpenShell gateway. Use a trusted client certificate with `OU=operator`. Set `operatorTls` on the [selected Backend](../../backends.md#openshell-gateway) to the mounted file paths.
2. Keep management access to `GetGatewayInfo`, `GetWorkspace`, `GetProviderProfile`, and `GetProvider`. TokenService uses it to verify the store, Workspace, Provider, and version before and after each read. Only `GetProviderCredentials` uses the operator connection to read the selected key.

OCC checks `operate` on the exact Source. If operator access is missing, the read fails, or identity changes, OCC refuses export without a fallback. Workloads receive only the bound value. This option does not enable OpenShell Source delivery to Envoy or change model authentication.
