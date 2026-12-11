# Use an external OpenShell gateway

Replace the [local OpenShell profile](local-kubernetes-development.md#start-the-openshell-fail-closed-profile)'s
pinned in-cluster gateway with one you already operate, authenticated by an
OIDC client-credentials grant. The control plane, compute cluster, and Agent
workflow stay the same.

## Select the gateway

Export the four `OCC_DEVELOPMENT_OPENSHELL_*` variables from the
[environment variables cheat sheet](../../reference/cheatsheets/environment-variables.md)
before `./scripts/dev-up`:

```bash
export OCC_DEVELOPMENT_OPENSHELL_GATEWAY_ENDPOINT=https://openshell-gateway.example.com:8443
export OCC_DEVELOPMENT_OPENSHELL_OIDC_TOKEN_URL=https://idp.example.com/realms/openshell/protocol/openid-connect/token
export OCC_DEVELOPMENT_OPENSHELL_OIDC_CLIENT_ID=occ-development
export OCC_DEVELOPMENT_OPENSHELL_OIDC_CLIENT_SECRET_FILE=/secure/openshell-client-secret
```

When the gateway's Kubernetes driver identity is not the bundled
`openshell-gateway`, also export it so the launcher's supervisor policies admit
its workspace namespaces:

```bash
export OCC_DEVELOPMENT_OPENSHELL_GATEWAY_ID=operator-gateway
```

The endpoint must be an `https` origin without a path; the token URL must be
the issuer's full token endpoint over `https` (or `http` to a numeric loopback
address), and the client-secret file must exist and be nonempty. The four
variables select the external gateway together or not at all. When the gateway
or the issuer uses a private certificate authority, also export
`OCC_DEVELOPMENT_OPENSHELL_CA_FILE` with an absolute path to its PEM bundle;
the launcher mounts it into the API and worker so both the gateway connection
and the token request trust it. Without it the controllers' system trust store
applies. The [protected profile](local-openshell-images.md#select-the-protected-profile)
cannot select an external gateway, and the external gateway requires the
Kubernetes-only control plane; the launcher refuses both combinations.

## What the launcher changes

The launcher still installs the Agent Sandbox controller, RuntimeClass, and
workspace chart in its k3d cluster, and still imports the supervisor and static
sandbox launcher images its workspaces need, but skips the in-cluster gateway,
its image, and its JWT assets. The Installation's `openshell` Backend
authenticates with an OIDC client-credentials grant (see the
[OpenShell Backend](../../reference/backends.md#openshell-gateway) reference),
and the profile's NetworkPolicies admit the API, worker, and Agent Gateway
egress to the gateway's resolved addresses. The client secret is copied into
the private state directory and mounted read-only into the OCC API and worker.
Supervisor Pods run in the Workspaces the external gateway reconciles, so their
network policies come from that gateway, not from this profile.

## Prepare the gateway

The external gateway must reconcile Workspaces in the launcher's cluster:

1. configure its Kubernetes driver for `workspaceMode: managed`, the same mode
   the [bundled integration](../../reference/drivers/kubernetes-openshell-compute.md)
   requires, with `allowed_pod_labels` covering `openclaw.dev/*`,
   `app.kubernetes.io/name`, and `app.kubernetes.io/managed-by`. Give the driver
   a gateway identity, and export the same value as
   `OCC_DEVELOPMENT_OPENSHELL_GATEWAY_ID` when it is not the bundled
   `openshell-gateway`, because the workspace namespaces carry it in their names
   and labels;
2. set the driver's `grpc_endpoint` to the gateway address the launcher's Pods
   can reach, because Supervisor Pods dial it;
3. point the driver's static `namespace` at an existing namespace in the
   launcher's cluster, and put the gateway's CA bundle in a Secret in that
   namespace named by `client_tls_secret_name`, so Supervisor Pods trust the
   gateway's TLS;
4. give the gateway's Kubernetes identity access to the launcher's cluster
   (namespace, Sandbox, Pod, Secret, Service, and NetworkPolicy management in
   managed mode); and
5. configure its OIDC validation with the audience you request, and give the
   OCC client's token the gateway's admin role (default `openshell-admin`) or
   membership in every Workspace it reconcils. Tokens without that authority
   are refused on Workspace operations; and
6. give the gateway's Supervisors the launcher's private Gateway CA, because
   inspected workspace-node connections terminate TLS in the Supervisor. The
   bundled profile stages that CA through
   `supervisor.network.additionalCaConfigMapName`; configure the equivalent on
   the external gateway.

The gateway's workspace namespaces are named `openshell-{gateway id}-{workspace}`;
OCE never creates or labels them. The credentialed OpenShell proofs in the
[testing guide](../../testing/openshell.md) run against the profile's own
gateway; run them on a profile without this selection.

## Limits

`OCC_DEVELOPMENT_OPENSHELL_CA_FILE` must carry every CA the gateway's and the
issuer's certificates need; the controllers' system trust store applies
otherwise. The same bundle verifies both the gRPC channel and the token
request, so a private-CA issuer works without extra trust inputs. For a
production Installation that uses `oidcClientCredentials`, make sure any
independent egress rules allow HTTPS from the API and worker Pods to the
issuer's token endpoint. The stock chart ignores `auth.oidc.egressCidrs`.
