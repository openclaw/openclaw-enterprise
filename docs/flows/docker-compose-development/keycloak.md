---
created: 2026-10-07
updated: "2026-12-12 07:56"
last_updated_session: authoring-run/6b77702b-46b4-4b64-88f4-8d6e1649439b
---

# Local Keycloak startup and teardown

## Overview

Trace `occ dev up` with the optional Keycloak profile through OIDC administrator
sign-in, then startup rollback or `occ dev down`. This is a disposable development
Installation; see the [operator procedure](../../guides/deploy/local-kubernetes-development.md#sign-in-through-keycloak).

## Entry Points

- `internal/occdev/up.go:Up`: selects the validated Kubernetes-only profile.
- `internal/occdev/openshell_k3d.go:upK3d`: owns provisioning and failure cleanup.
- `internal/occdev/down.go:Down`: validates private state before teardown.

## Flow

```mermaid
graph TD
  A["Validate profile and ports<br/>Record private state"] -->|Recorded| B
  A -->|Record incomplete| T["No cluster created<br/>Inspect any retained state"]
  subgraph setup[" "]
    B["Prepare chart and create k3d"] --> C["First Helm pass<br/>Password sign-in and Go-minted gateway/Keycloak TLS"]
    C --> D["Install Keycloak, Pod DNS and TLS"]
    D --> E["Verify discovery, client and OCE readiness"]
    E --> F["Second Helm pass<br/>OIDC and recovery-only passwords"]
    F --> G["Recovery sign-in and versioned Alice attachment"]
  end
  G --> H["Print browser setup and credential paths"]
  setup -->|Failure at any step| K{"Keep failed stack?"}
  K -->|Yes| S["Keep remaining resources and state"]
  K -->|No| X["Clean up owned resources"]
  S -->|occ dev down| X
  H -->|occ dev down| X
  X -->|Confirmed| Y["Remove private state"]
  X -->|Incomplete or uncertain| Z["Inspect cleanup error<br/>Reconcile remaining resources"]
```

## Execution Trace

### 1. Validate before claiming resources

`internal/occdev/openshell_k3d.go:upK3d`.

`OCC_DEVELOPMENT_SIGN_IN=keycloak` requires Kubernetes compute and control plane
with sandbox `none`. Before claiming state, startup rejects another publication
on reserved port 443 and checks that no listener already serves it. The engine
must also be able to bind and forward that port. k3d publishes
`127.0.0.1:443` to NodePort 30443; the dedicated Envoy listener forwards to
Keycloak on port 8080. Inside the cluster, the Envoy Service sends HTTPS traffic
to the Envoy Pod on port 10443.

### 2. Provision the realm and its network path

`internal/occdev/keycloak_k3d.go:installDevelopmentKeycloak`.

`internal/occdev/bootstrap.go:prepareBootstrapCredentials` removes one optional
LF or CRLF before saving the password, preserving spaces and rejecting remaining
line breaks or NUL. Its private `initial-admin-password` file supplies both the
bootstrap Secret and subsequent administrator sign-ins.

Before the first Helm pass, startup mints a name-constrained local gateway CA
(3-month lifetime, discarding the CA private key in memory) and both gateway
and Keycloak leaf certificates in Go, writes `gateway-ca.crt` for browser trust
alongside the private leaf files, and installs OCE with password sign-in using
existing TLS and CA Secrets. Startup then installs the pinned Keycloak image and
shared realm in `occ-development-keycloak`, storing generated credentials in
private state files. A local-path volume preserves the realm across Pod
restarts. A CoreDNS rewrite maps the Keycloak hostname to the Envoy Service, and
startup restarts CoreDNS to load it; the launcher prints the host's manual
hosts-file entry separately. Startup verifies the Go-minted Keycloak leaf
against `gateway-ca.crt` and applies `occ-development-keycloak-tls` directly in
the Keycloak namespace without waiting on a cert-manager `Certificate` or
copying a Secret.
HTTPS discovery through the host publication and admin-API client-secret and
redirect-URI readback must succeed. The installation-time realm-hash warning
is not continuous drift detection; ordinary `up` rejects existing state/clusters.

### 3. Enable OIDC and attach the administrator

`internal/occdev/keycloak_k3d.go:signInDevelopmentKeycloak`.

After OCE readiness, the launcher signs in through the verified Console HTTPS
endpoint with the bootstrap password and reads the administrator's ID. It
reads the dedicated Envoy Service through the owned kubeconfig and context.
The Service identity, Gateway ownership labels and selectors, TLS ports and
ClusterIP addresses must validate before any second-pass change; an absent or
invalid Service fails closed. The API uses the chart's unrestricted control-plane
egress, so startup does not derive provider CIDRs or add an API-only egress policy.
It replaces `helm-values.json` with complete second-pass values, applies the OIDC
client Secret, and runs Helm again. That pass enables OIDC and recovery-only
passwords and preserves the configured Agent browser access. Sessions use the
shared cookie domain derived from the Console and Agent DNS hosts.
Once the API advertises OIDC, the launcher obtains a fresh recovery session and
reads the account version. It attaches Alice's fixed subject through the real
account API with `expectedVersion`; attachment invalidates existing account
sessions. The launcher does not retry the identity mutation. Startup then prints
the Console URL, credential paths, both CAs and hosts instructions. See the
[operator procedure](../../guides/deploy/local-kubernetes-development.md#sign-in-through-keycloak).

### 4. Remove owned state or retain it for recovery

`internal/occdev/down.go:Down`, `internal/occdev/down.go:cleanup`.

If [`OCC_DEVELOPMENT_KEEP_ON_FAILURE`](../../reference/settings/development.md)
is nonempty, a startup failure after the state lock leaves the directory and
any resources in place. A failed initial write of `.openclaw-development` or
`state.json` precedes cluster creation. Inspect any retained directory with
its owner. `occ dev down` stops nothing if it cannot validate the record.
With a valid record, run it from the same environment and state directory.

Rollback and `occ dev down` use the recorded engine, private kubeconfig and
exact context. Cleanup tries to remove the Keycloak namespace and realm volume
before deleting the cluster. Namespace deletion failure triggers a warning.
If cluster deletion fails or k3d cannot confirm rollback after a failed
creation, the launcher keeps state for another `occ dev down` attempt.
Successful cleanup removes the directory. Startup rollback can still fail
to remove a service key copied outside it. Check the error and reconcile
that file with its owner.

Teardown destroys the realm. Remove manual host entries and browser CA imports.
The Go-minted gateway CA and `occ-development-keycloak-tls` leaf expire after 3
months with no automatic renewal; recreate the stack with `occ dev down` and
`occ dev up` to rotate them.

## Debugging and Verification

Run the [real launcher cases](../../testing/kubernetes.md#keycloak-local-launcher-coverage)
only with their owned disposable fixture. They cover browser login, recovery,
realm persistence, second-pass failure and cleanup. After the OIDC upgrade, the
test verifies HTTPS from each API Pod to the Keycloak discovery endpoint and a
separate test listener. The browser imports the two printed CA files into a fresh
NSS database and maps only the printed hosts line. The realm-hash warning runs only at
installation. A retained-state error names the directory needed by `occ dev down`;
repair access to its recorded engine and cluster before retrying cleanup.

## Related docs

- [Development startup](startup.md).
- [Local Kubernetes development](../../guides/deploy/local-kubernetes-development.md).
- [OIDC sign-in](../../guides/deploy/oidc-sign-in.md).

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-12 07:56: Trace startup rollback and retained state with local TLS issuance. (authoring-run/6b77702b-46b4-4b64-88f4-8d6e1649439b - 62483aeef12e5b30f1f26b8e9271613db80f05d4)

- 2026-11-25 05:27: Show startup failures and distinguish the egress probe from chart policy. (authoring-run/1d922c92-8b45-44c2-a262-4ffbc2dbb2a0 - ae11b336243e2ce8eb49621c9692f646bac50caa)

- 2026-11-25 01:56: Correct the Keycloak API egress verification. (authoring-run/06feb2e3-996e-40d6-a270-aeddb1788c6e - b864dac3a0b3ff56f58a08def6ad50c8e4c0c821)

- 2026-11-24 23:32: Show when failed startup retains the stack for inspection. (authoring-run/b64d1ba0-cd47-4cf2-a42e-74d6fdf1c2db - 6db04e3f96928c3ef990712fb53a5bdda596c2ff)

- 2026-11-24 10:41: Remove issuer CIDR derivation from API control-plane egress. (authoring-run/327102e0-6dec-42cc-b735-3c5cfe2874d3 - 219356409a900924f407bb247b6bc064710a218a)

- 2026-11-16 16:16: Persist the initializer's normalized password for both Keycloak setup sign-ins. (authoring-run/a92d5e93-e5c6-44c1-acf1-b4d08ee54a70 - ecbcd544cb7e6eebb97ff293676af2f437fb6444)

- 2026-10-08 09:57: Documented Keycloak egress repair and manual qualification. (authoring-run/e5c12029-7b1c-4214-a4b9-bde04d03ab41 - 12719f1d366291b774eb9d4948be451c9dd7d805)

- 2026-10-07 23:35: Traced optional Keycloak startup and cleanup. (authoring-run/aaa97aa0-d766-4366-af99-089d183c088a - c14b315969527a4e1f3fc3bd525e54d2ed5ec030)
