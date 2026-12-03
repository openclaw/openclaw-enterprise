---
rfc: ../rfcs/20261126-credential-source-consolidation.md
---

# Implementation plan for Credential Source consolidation

- **ID** RFC-20261126-credential-source-consolidation
- **Delivery status** Planned.
- **Source baseline** `feb8e7e6e81cb98745a7ed301cd9e4230610ade0`

Users manage credentials in one Credential Source inventory. Slack user and
channel IDs stay in Configuration. TokenService keeps private Source and Client
storage. Compute keeps its workload delivery copies.

## Delivery order

1. **Move remaining callers.** Use exact Source references for model auth,
   Presets, guided provisioning, authenticated Gateway channel egress, and
   Gateway startup credentials. Include the first-Agent CLI and bundled
   Presets. [Gateway and proxy delivery](https://github.com/openclaw/openclaw-enterprise/pull/7486)
   covers Gateway startup, channel proxy authentication and guided provisioning.
   The [Secret Driver amendment and implementation](https://github.com/openclaw/openclaw-enterprise/pull/7939)
   can proceed independently. Model conversion and public removal remain separate.
2. **Qualify embedded model delivery.** Worker resolves the admitted Sources.
   Compute puts the values in the revision's Gateway Secret and starts the
   testing-only embedded Pod with its normal credential inputs. Verify an
   OpenClaw turn with its configured endpoint, update on managed redeploy,
   and withdrawal and cleanup while a second Agent keeps using the Source.
3. **Discard old records.** Retire revisions and settle queued work that use
   legacy bindings before dropping them. Check owner identity and confirm old
   material is absent before deleting its public record. A failed confirmation
   retains the record. Keep the schema removal blocked while public data remains.
4. **Remove the public surface.** Remove Namespace Secret CRUD and permission
   routes, binding shapes, grants, persistence, CLI commands and generated
   contracts, and the whole legacy Credentials section. Keep historical audit
   records readable. Verify real Source enrollment and reuse in the Console
   and that the old HTTP paths are gone. Confirm private Source and Client
   storage and Compute delivery still work after the schema change.

## Qualify OpenShell-owned Gateway credentials

Follow the [operator authority decision](../rfcs/20261126-credential-source-consolidation.md#openshell-owned-gateway-credentials)
within the development preview with Kubernetes Compute and the paired
OpenShell Sandbox and Credential Proxy.

1. In controller composition, qualify the selected OpenShell owner for Gateway
   bindings and Slack only when its Backend configures `operatorTls`. Worker
   uses that same installed owner. Keep owner maintenance separate. The shared
   qualification check must not extend export to Envoy or change model support.
2. Keep the existing IAM checks. Saving requires Configuration create or update
   and `operate` on each exact same-Namespace Source. Directory lookup requires
   bot Source `operate` and Agent create, Agent update or Configuration update
   for the requested context. Deploy requires Agent deploy, Configuration read
   and Source `operate` for the caller. The Agent principal also needs Source
   `operate`. Only managed transactional Native IAM can add a missing grant.
3. Reuse `resolveCredential` on the pinned TokenService instance. Before and
   after export, the management identity needs `GetGatewayInfo`, `GetWorkspace`,
   `GetProviderProfile` and `GetProvider` to verify the store and saved identities.
   Export requires operator authentication on the fixed HTTPS endpoint and a
   trusted client certificate with `OU=operator`. Request only the bound key
   with `GetProviderCredentials`. The RPC selects by name. Keep exclusive
   Workspace control and never reuse its name. Worker passes the value and
   checked Provider version to Compute in memory.

Extend the existing OpenShell and Gateway integration workflows.

- With management access alone, native attachment still works. Missing
  operator configuration, a denied read, or a mismatched Provider must prevent
  new staging and Slack calls. Check exact IAM denial before export.
- With operator access, exercise Slack bot validation and directory lookup.
  Check Socket Mode app-token validation and HTTP omission. Keep user and
  channel IDs in Configuration.
- Use a real Gateway feature with a test credential. Replace the Source value
  and restart the Pod on the same revision. Verify the feature still uses the
  staged value. Managed redeploy must use the replacement. Check that the
  dedicated Harness receives neither value and no workload gets the operator
  key. Verify withdrawal blocks managed reuse. After the Pods exit, verify
  retirement or Stop removes their copy and leaves the Provider usable.

## Remaining launch and restore callers

- Defer Dedicated Codex without a Sandbox and Credential Proxy. Check Deploy,
  guided provisioning, and the upgrade forecast before any revision, work, or
  Stop is recorded. Keep old revisions eligible for cleanup. Move first-Agent
  examples and smoke to paired Codex or embedded static OpenClaw.
- The split-layout importer currently recreates Secrets on the target release.
  Reject unsupported credential bindings before creating target resources.
  Operators recreate credentials as Sources and update their bindings.

## Release gates

- A running Agent that the new version cannot redeploy blocks the upgrade
  before its first Stop. Users recreate credentials as Sources.
- A supported authenticated Envoy runtime proves use, refusal without
  fallback, and slot cleanup on retirement. Gateway startup and model delivery
  each need their own runtime proof.
- The isolated LAB update follows a reviewed candidate with green checks and
  current Credentials screenshots and walkthrough.
