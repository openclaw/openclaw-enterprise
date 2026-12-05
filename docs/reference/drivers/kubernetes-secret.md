# Kubernetes Secret Driver

The Kubernetes Secret Driver stores private values for OCC TokenService.
To provide a model key or a Gateway credential, register a
[Credential Source](../credential-sources/managed-static.md#register-a-source).
The separate Namespace Secret API still supports storage. Agents cannot
bind these Secrets.

The [SecretDriver base contract](secret.md) defines the shared interface, IAM, and
lifecycle. This page owns Kubernetes setup and operator procedures.

OCC stores [Codex device-login sessions](kubernetes-compute/codex-oauth-storage.md)
in PostgreSQL.

Single-cluster Compute uses the tenant workload namespace, including adopted
namespaces. The two-cluster profile retains separate control-cluster storage.
Namespace workload managers are trusted with both Gateway and Harness roles.

## Requirements

- The bundled Kubernetes Compute Driver must select or create the backing
  tenant storage namespace for the OpenClaw Namespace.
- Wait for the OpenClaw Namespace to be `ready` before creating or updating
  a Namespace Secret.
- The controller API needs tenant-local Kubernetes Secret `get`, `create`,
  `update`, `patch`, and `delete` permission in each tenant storage namespace.
  The trusted worker reads admitted sources and manages selected runtime projections
  in the data plane. Workload ServiceAccounts receive no Secret API permissions.
- The caller needs [OCC permission](secret.md#iam) for the operation.
- Secret values must be nonempty UTF-8 strings without NUL bytes, at most
  65,536 UTF-8 bytes, and fit the OCC request-body limit.

The Installation operator remains responsible for Kubernetes at-rest
encryption, safe backups, tenant-local RoleBindings, metadata-only audit
configuration for Kubernetes Secret operations, and OCC IAM policy.

## Configure the driver

Select the bundled driver in the trusted Installation startup YAML. The API and
worker must read the same file through `OCC_CONFIG_PATH`.

```yaml
drivers:
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: inCluster
```

The driver also supports an explicit kubeconfig for local verification:

```yaml
drivers:
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: kubeconfig
        kubeconfigPath: /secure/operator/oce-kubeconfig
        context: oce-production
```

The driver does not accept installed packages, injected Kubernetes clients,
ambient kubeconfig fallback, unverified TLS, caller-selected Kubernetes
namespaces, or caller-selected Kubernetes Secret names. Backend identity is
OCC-owned metadata.

<a id="installation-private-oauth-client-secrets"></a>

## TokenService private custody

Helm provisions a Kubernetes namespace for private Source and credential Client material. Outside Helm, select a dedicated namespace with `OCC_INSTALLATION_SECRET_NAMESPACE`. The Driver defaults to `oce-installation-secrets`. Grant the API permission to get, create, update, and delete Secrets there. Grant the Worker get and delete. Keep tenant workloads and tenant RoleBindings out of this namespace.

The Driver creates one Opaque Secret per private address. A Source address identifies its Namespace and Source. A Client address identifies the Client in its registered scope. Before using or deleting a Secret, the Driver checks the Installation ID, private address and Driver identity. Kubernetes checks the resource version on replacement and deletion.

The Driver checks for absence after a requested deletion. While Kubernetes holds the object for deletion, the Driver refuses to use or replace it. See [how OCC retires Source material](secret.md#source-and-client-storage).

If Kubernetes returns a new object that fails ownership checks, the Driver attempts cleanup with the returned UID and resource version. This protects a replacement or changed object. This failed-create path does not wait for deletion. If cleanup is uncertain, check the original address and ownership before taking action.

## Create a Namespace-owned Secret

Use this operation only for standalone storage. Keep the value in a protected file or secret manager output; do
not put it in a shell command, URL, log line, or example JSON checked into
source.

Use `OCC_URL` and the protected `OCC_SERVICE_KEY_FILE` from
[operator authentication](../../guides/deploy/production-installation.md#authenticate-to-the-production-api),
plus `NAMESPACE_ID`. This Node.js example sends the key and value from protected
files, follows no redirects, and prints only the metadata response. If the API
uses a private CA, configure `NODE_EXTRA_CA_CERTS` with its CA bundle first.

```bash
umask 077
SECRET_VALUE_FILE=/secure/operator/example-api-token
export NAMESPACE_ID

node --input-type=module - "$SECRET_VALUE_FILE" <<'JS'
import { readFileSync } from "node:fs";
const value = readFileSync(process.argv[2], "utf8").replace(/\n$/, "");
const { data: { key } } = JSON.parse(readFileSync(process.env.OCC_SERVICE_KEY_FILE, "utf8"));
const url = new URL(`/namespaces/${encodeURIComponent(process.env.NAMESPACE_ID)}/secrets`, process.env.OCC_URL);
const response = await fetch(url, {
  method: "POST", redirect: "error",
  headers: { "x-api-key": key, "content-type": "application/json" },
  body: JSON.stringify({ name: "example-api-token", value }),
});
if (response.status !== 201) {
  const error = (await response.json().catch(() => null))?.error;
  throw new Error(`Secret creation failed: HTTP ${response.status} ${error?.code ?? ""}: ${error?.message ?? ""}`);
}
console.log(JSON.stringify(await response.json()));
JS
```

A successful create returns HTTP `201` with metadata only:

```json
{
  "data": {
    "id": "sec_123e4567-e89b-42d3-a456-426614174000",
    "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
    "name": "example-api-token",
    "ref": {
      "kind": "secret",
      "namespaceId": "ns_123e4567-e89b-42d3-a456-426614174000",
      "id": "sec_123e4567-e89b-42d3-a456-426614174000"
    }
  },
  "meta": { "requestId": "req_123e4567-e89b-42d3-a456-426614174000" }
}
```

OCC stores the Secret ID, Namespace ID, selected driver ID, and opaque
Kubernetes backend reference. The value is stored only by the driver and is
never returned by OCC. To enroll a managed model credential, use the
[Credential Source API](../credential-sources/managed-static.md#register-a-source).
Its custody is separate from Namespace Secret registration.

List readable metadata with `GET /namespaces/:namespaceId/secrets`; see the
[SecretDriver IAM contract](secret.md#iam) for collection and exact-Secret checks.
The list does not query Kubernetes or return values.

## Update and redeploy

Choose the object that owns the credential.

- **Credential Source.** [Update the Source](../credential-sources/managed-static.md#update-a-source).
  For direct model or Gateway delivery, redeploy each Agent that needs the new
  value. A replacement Pod reuses its revision's copy. For a proxied model,
  follow the [model key replacement procedure](../../guides/deploy/credential-lifecycle.md#replace-an-occ-tokenservice-managed-model-key).
- **Channel and transport credentials.** Follow the
  [replacement procedure](../../guides/deploy/credential-lifecycle.md#channel-and-transport-credentials)
  for the selected recipient.
- **Namespace Secret.** Send `PATCH /namespaces/:namespaceId/secrets/:secretId`
  with `{ "value": "<replacement>" }` through a protected input. Success
  returns `200` with the same metadata. This operation changes no Source
  or deployed credential.

If a key is exposed, revoke it at the issuer immediately. For routine rotation
with overlapping keys, confirm which key the recipient used before revoking
the previous one.

### Find a Secret's consumers

`occ secret get "$SECRET_ID"` and
`GET /namespaces/:namespaceId/secrets/:secretId` return metadata and
`callerPermissions`. OCC checks permission again when you update or delete.
The `consumers` field describes references to that Namespace Secret. It
cannot identify Agents using a Credential Source. If OCC finds a stored
reference, it reports IDs you may read and counts hidden references. A
truncated result covers only the first 50.

## Delete

Delete only unreferenced Secrets. This example uses an authenticated human
session from [service-key recovery](../../guides/deploy/service-keys.md#sign-in-as-a-human-administrator)
at the configured `OCC_URL`. Set `OCC_ORIGIN` to the configured Console origin
from `OCC_AUTH_BASE_URL` (scheme, host, and optional port only):

```bash
curl --fail-with-body -sS \
  "$OCC_URL/namespaces/$NAMESPACE_ID/secrets/$SECRET_ID" \
  -X DELETE \
  -H "Origin: $OCC_ORIGIN" \
  -b "$OCC_SESSION_COOKIE_JAR"
```

Successful deletion returns `204`. A stored reference blocks deletion with
`409`. [Check the references](#find-a-secrets-consumers) with their owners.
Remove Namespace Secrets before deleting their Namespace.

The Driver checks the stored backend identity and confirms that the object
is gone. If a finalizer delays deletion, OCC returns `503` and retains the
record. Retry the same delete after Kubernetes finishes. The Driver refuses
to adopt a different object at the same address.

## Troubleshooting

- **Secret create returns `409`:** For `RESOURCE_CONFLICT` with "A Secret with
  this name already exists in this Namespace", choose another name or update the
  existing Secret. For `NAMESPACE_NOT_READY`, wait until the platform Namespace is
  `ready` and its backing Kubernetes namespace is bound to the exact Namespace ID.
- **Secret delete returns `409` `RESOURCE_CONFLICT`:** Check
  [stored references](#find-a-secrets-consumers).
- **Secret operation returns `403`:** Check OCC permission for the exact Secret
  or parent Namespace. Kubernetes RBAC does not grant OCC permission.
- **Secret operation returns `503`:** Check Kubernetes authentication, TLS,
  tenant namespace readiness, API RoleBinding, and whether the backend object
  still has exact OCC labels and annotations. A message naming a fix instead means the
  Secret was stored through a previously selected Secret Driver; see the
  [SecretDriver lifecycle](secret.md#lifecycle).
- **Configuration update is rejected:** Check each
  [Source binding](../configuration/secrets.md#secret-bindings) and the
  caller's exact Source permissions.
- **A rotated value is not visible:** Follow [Update and redeploy](#update-and-redeploy)
  for the delivery method. A Pod replacement does not refresh a revision copy.

## Related

- [Namespace configuration](../configuration.md)
- [Settings](../settings.md)
- [Production Kubernetes deployment](../../guides/deploy.md)
- [Kubernetes Compute Driver](kubernetes-compute.md)
- [Platform design](../../design/safeguards.md#secret-access)
- [SecretDriver storage and delivery spec](../../../specs/.archive/14-secret-driver.md)
