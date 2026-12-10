---
created: "2026-12-07"
updated: "2026-12-07"
last_updated_session: "authoring-run/606a0c06-a5fd-4aea-b00a-399f6579a1de"
---

# Private Gateway certificate flow

## Overview

Helm requests the private Envoy listener certificate from cert-manager. The
optional external-issuer profile changes only the leaf's cryptographic request.
The operator owns issuer custody, trust distribution and recovery; cert-manager
owns issuance and renewal. This flow ends when Envoy serves the leaf and OCC
can open a normally verified native Gateway connection.

## Entry Points

- Trigger: render or upgrade the Enterprise Helm release with
  `gatewayRouting.private.certificateProfile`.
- Source: `deploy/helm/openclaw-enterprise/templates/_gateway-routing.tpl:openclaw.gatewayRouting.validate`
- Assumptions: Gateway API, Envoy Gateway, cert-manager, an admitted issuer and
  the existing service-key Secret are available.

## Flow

```mermaid
graph TD
  A["Operator selects chart values"] --> B{"Profile is empty?"}
  B -->|Yes| C["Keep existing issuer and leaf defaults"]
  B -->|No| D["Require external issuer and public CA bundle"]
  D --> E["Render P-384 / SHA-384 leaf request"]
  C --> F["cert-manager writes the existing TLS Secret"]
  E --> F
  F --> G["Envoy serves the renewed leaf"]
  G --> H["OCC verifies CA and hostname for native requests"]
  H --> I["Operator verifies renewal or restores prior issuance"]
```

## Execution Trace

### 1. Validate the chart-only selection

`deploy/helm/openclaw-enterprise/templates/_gateway-routing.tpl:openclaw.gatewayRouting.validate`
rejects unknown or non-string profiles. The named profile also requires cert-manager TLS mode, routing,
an explicit issuer and a public CA Secret/key pair. The existing issuer kind,
group, DNS, Secret separation and routing checks still apply. No profile field
is passed to the Compute Driver.

### 2. Request the leaf and retain its identity

`deploy/helm/openclaw-enterprise/templates/gateway-routing.yaml:142`
renders the same leaf Certificate name, DNS SAN, issuer reference, TLS Secret,
2,160-hour duration and 720-hour renewal window. The named profile adds ECDSA
P-384, PKCS#8, `Always` key rotation, SHA-384 and server-auth usages. With an
empty profile, the generated P-256 root and both issuer modes are unchanged.
The requested SHA-384 algorithm controls the CSR signature. The issuing CA's
signing key and policy determine the certificate signature, so qualify the
issued certificate as well as the request. Unsupported issuer policy can leave
the Certificate unready or produce a certificate outside the selected profile.

### 3. Deliver public trust and serve the certificate

`deploy/helm/openclaw-enterprise/templates/deployments.yaml:399`
mounts the public CA bundle for the OCC API and worker. Node reads
`NODE_EXTRA_CA_CERTS` at process startup. Envoy observes the existing leaf Secret;
renewal under the same CA needs no OCC trust change. A CA transition requires a
verifier-first overlapping bundle, OCC restarts and replacement of Harness nodes
that hold the old public CA snapshot.

### 4. Verify native access and recover

`apps/controller/src/gateway/private-client.ts:withPrivateGatewayClient` opens
private WSS connections with the existing service identity and normal CA and
hostname verification. `apps/controller/src/gateway/workspace-files-client.ts:createNativeWorkspaceFilesAccess`
checks native grants and handles file RPCs. The operator restores the previous
issuer and empty profile if issuance or fresh native requests fail, retaining
overlapping trust until recovery is proved. Root retirement is a separate
operator decision.

## Configuration and recovery

This procedure starts with an installation already using an external issuer
(`issuerRef.name` is nonempty). After qualifying the new issuer and every
Gateway client, add the optional leaf profile to the existing Helm values:

```yaml
gatewayRouting:
  private:
    issuerRef:
      name: organization-private-ca
      kind: ClusterIssuer
      group: cert-manager.io
    caSecretName: occ-private-gateway-ca
    caSecretKey: ca.crt
    certificateProfile: ecdsa-p384-sha384-v1
```

The CA Secret contains the public bundle, not the signing key. Migration from
the chart-generated CA is not qualified by this scenario: selecting an external
issuer removes the chart-managed issuer and root Certificate resources, and
the chart refuses a separate CA bundle while `issuerRef.name` is empty. Qualify
that migration and preserve its signing and recovery resources separately.
For an already-external-issuer installation, first distribute
a bundle that trusts both old and new issuers, restart OCC API and worker, and
replace Harness nodes that received the old CA snapshot. Verify existing native
workspace access before changing issuance. Keep the existing hostname, leaf
Secret name and service-key Secret. Apply the reviewed Helm values, wait for the
Certificate to become Ready, inspect the issued P-384/SHA-384 certificate and
verify fresh native requests through Envoy. Force a renewal in an isolated
qualification installation and verify that access survives the changed key.

For recovery, restore the previous issuer and empty profile while retaining the
overlapping CA bundle; wait for a usable leaf and verify fresh native access.
Remove an old trust anchor only after every consumer has moved and the recovery
window is closed. Changing the leaf profile alone never rotates the root CA.
See the [lifecycle reference](../reference/gateway-routing.md#tls-and-certificate-lifecycle)
and [qualification coverage](../testing/kubernetes.md#private-certificate-profile).

## Debugging and Verification

- Render the chart and inspect only the private leaf Certificate. Unknown or
  incomplete profiles fail before any resources are applied.
- Check Certificate Ready, issuer policy, the requested/issued signature and
  public-key algorithms, Secret identity, and the certificate Envoy actually
  serves. Never log a signing or leaf private key.
- Run the chart test and the installed
  [private certificate scenario](../testing/kubernetes.md#private-certificate-profile).
  A chart render proves the request; only the installed scenario proves issuance,
  Envoy adoption, native access, renewal and recovery for its recorded versions.

The production chart test renders the complete default, external-issuer and
`ecdsa-p384-sha384-v1` configurations. It checks unchanged non-leaf resources,
Secret names and renewal times, and refuses incomplete or unknown profiles.

```sh
node --test tests/integration/production-kubernetes-packaging.test.mjs
```

The Kubernetes/Codex QA scenario `private-gateway-certificate` selects
`OCC_DEVELOPMENT_GATEWAY_TLS_MODE=cert-manager` for its run-owned installation.
The launcher installs the pinned cert-manager release and records explicit
cert-manager chart values. Ordinary development retains its Go-minted
`existingSecret` TLS. The scenario first runs the native workspace test against the actual image from the regular source build
and the image lane's pinned Envoy release. Its result records both image
identities and requires one passing test with no skips. The scenario then creates a
disposable P-384 intermediate CA beneath the installation's existing CA. It
checks the intermediate's public key and signature chain before applying a
separately named, chart-rendered leaf through that issuer. The scenario changes
only the owned Gateway's private certificate reference, with UID, resource-version
and complete-listener preconditions. Both issuance paths share the existing
trust anchor; the original CA, OCC trust and Harness snapshots stay unchanged.
The scenario checks the SHA-384 leaf served by Envoy with normal TLS verification,
reads a native workspace file through OCC and requests manual renewal through
the pinned cert-manager Certificate status API. It keeps the disposable leaf
Secret present and requires the same Secret UID, a higher Certificate revision,
a changed serial and public key, the new leaf served by Envoy, and fresh native
workspace access. The certificate scenario runs after all independent Agent
scenarios and their cleanup have joined, before later installation-wide work.
Cleanup restores that exact Gateway reference and verifies the original served
certificate, unchanged Certificate spec, TLS Secret UID/data/ownership, launcher
values and native access. The original cert-manager Certificate and Secret are
never rewritten or deleted. It then deletes the disposable leaf, issuer, CA
Certificate and signing Secret. Failed recovery retains the run-owned installation
and preserves both the scenario failure and recovery failure; fixture cleanup does
not repeat a failed mutation. Run it through the
[QA matrix](../testing/ci.md#qa-matrix) with the installation and model prerequisites.
It establishes compatibility for the exact images and supplier versions in that
run; it does not designate a supported release or qualify a production CA or a
migration from the chart-generated CA. Historical runs that delete the leaf
Secret establish Secret-loss reissuance, not in-place renewal.

For a separately admitted secretless issuer proof, the native workspace test
accepts `OCC_TEST_WORKSPACE_TLS_DIRECTORY` containing disposable `cert.pem`,
`key.pem` and `ca.pem`. The certificate must cover `localhost` and omit the IP SAN `127.0.0.1`. Run the real
native/Envoy image test once for each issued, renewed and recovered chain with
the intended public bundle. The test copies only those run-owned leaf files,
checks wrong-root and wrong-host refusal through the production WSS client,
uses normal TLS verification and removes its copies during cleanup. The issuer
proof owns and removes the original key files. This override is for direct
qualification; ordinary CI continues to generate its local certificate.

## Related docs

- [Gateway routing reference](../reference/gateway-routing.md#tls-and-certificate-lifecycle)
- [Operator transition procedure](../guides/deploy/workspace-routing.md#select-the-private-certificate-profile)
- [Workspace file flow](workspace-files.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-07 23:54: Qualify the leaf with a disposable P-384 intermediate while retaining the installed trust anchor (authoring-run/606a0c06-a5fd-4aea-b00a-399f6579a1de - b1004c5303ed31855834c0551478324ac45031cd)
- 2026-12-07 21:11: Document the accompanying private leaf profile and unchanged native trust boundary (authoring-run/8ecd78ea-ceef-4be5-9fca-efac1d93082b - d57d8c537529bd9d7f59d4e4a571eff210ca80c8)
