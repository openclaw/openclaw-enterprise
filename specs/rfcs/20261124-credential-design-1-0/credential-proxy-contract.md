---
rfc: index.md
---

# Read Credential Proxy rules from the Agent revision

Proposed amendment to [Credential Design 1.0](index.md). It changes the
[Worker and Proxy contract](worker-credential-configuration.md#caller-and-contract) and the
[storage of injection rules](generic-credential-presentations.md#driver-contracts).

## Decision

Store each binding with the requests that may carry its credential. The OpenClaw Control Plane
(OCC) approves those rules at deployment. The Worker tells Credential Proxy which bindings the
Agent may still use on a particular Sandbox. The Proxy reads their rules from the Agent revision.

Consider an OpenShell Agent with a model and the [reporting tool](index.md#how-does-an-agent-get-access).
An operator withdraws the tool's Source. After OpenShell detaches its Provider and OCC records
the withdrawal as complete, the Worker restarts. The revision still lists both bindings. Replaying
them would restore the tool's access. The Worker must check the withdrawal and configure only the
model. It does not need to send the model's rules again.

Today [Compute](../../../apps/controller/src/drivers/compute/kubernetes/index.ts) and the
[Worker](../../../apps/controller/src/worker.ts) pass copies of policies that are already in the
[Proxy context](../../../packages/contracts/src/drivers/credential-proxy/index.ts).
[Admission](../../../packages/occ/src/agent-deployment-admission.ts) also writes a second description
of credential delivery: `unprotected` (v2) without `credentialDeployment`, or `standalone` (v8)
with it. Neither label tells an operator whether the Agent runs in a Sandbox or whether the Proxy
is a separate service. Remove `executionAdmission`, including its mode and version. Validate the
delivery configuration at admission, when loading the revision and before launch.

This amendment leaves network policy unchanged. Installation ceilings, per-Agent editing and
live application are separate decisions.

## What OCC saves

OCC records each selected Agent Source once in the
[Agent revision](../../../packages/contracts/src/index.ts). Each `credentialSources` entry holds the
Source ID, type, TokenService instance ID and, when applicable, Connection Template ID and version.
When the model uses a Source, `harnessAuth.sourceId` refers to that entry. Keep explicit startup
instructions for Dedicated Codex. Gateway startup credentials and the Gateway's upstream proxy
remain separate.

For staged delivery, `credentialDeployment` identifies the selected Proxy registration,
implementation, configuration digest and Proxy Driver ID. It stores one `networkAccessPolicy` and
a nonempty list of bindings. Proposed binding shape:

```ts
interface DeploymentCredentialBinding {
  readonly bindingRef: string;
  readonly sourceRef: CredentialSourceReference;
  readonly consumer: DeploymentCredentialConsumer;
  readonly projection: { readonly environment: string };
  readonly injectionPolicy: {
    readonly allowedRequests: readonly CredentialInjectionRule[];
  };
}
```

Remove the parallel `injectionPolicies` list and its second `bindingRef`. For direct API bindings,
use `sourceRef.id` instead of repeating it in `consumer.sourceId`. Keep one direct binding per Source
and exclude the model Source from direct bindings.

[Validation](../../../packages/contracts/src/deployment-policy.ts) still requires unique binding
IDs and environment names, a matching Source in the Agent's Namespace and at least one allowed
request per binding. Each request must fit the consumer's authority and an independent network
allowance. Keep the [header on each request](generic-credential-presentations.md#how-the-proxy-applies-the-rules).
A public health check needs no credential binding.

## How the Worker configures a Sandbox

Proposed inputs to `configureDeployment`. The Agent revision fixes the rules and configuration ID.
Compute identifies the Sandbox instance. The Worker supplies the bindings still authorized for it.
Dashed arrows show the proposed contract changes.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
  flowchart:
    curve: linear
    nodeSpacing: 26
    rankSpacing: 28
    padding: 12
---
flowchart TB
  R["<b>Agent revision</b><br/>Bindings and rules"]
  C["<b>Compute</b><br/>Sandbox instance<br/>and configuration ID"]
  W["<b>Worker</b><br/>Active binding IDs<br/>and Source resolvers"]
  P["<b>Credential Proxy</b><br/>Configure the target for<br/>the active bindings"]
  R -.-> P
  C --> W
  W -.-> P
  classDef saved fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef action fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class R saved
  class C,W,P action
  linkStyle default stroke:#8B949E,stroke-width:1px
```

The Worker checks its claim, the current revision, Source ownership, permissions and withdrawals.
A pending withdrawal blocks reconfiguration. Omitting a binding does not detach it. OpenShell must
reject an omitted binding if its Provider remains attached. Strands Box releases material for
the entire revision. It must require exactly the admitted binding IDs before it calls a resolver
or writes material. A withdrawal on Box requires runtime retirement.

```ts
interface ConfigureInput extends CredentialDeploymentConfiguration {
  readonly bindings: readonly {
    readonly bindingRef: string;
    readonly resolveCredential: () => Promise<ResolvedCredential>;
  }[];
}
```

The [configuration](../../../packages/contracts/src/credential-deployment.ts) identifies the Namespace,
Agent, revision, Sandbox instance and expected configuration ID. Before calling a resolver, the Proxy
must verify the target and reject unknown or duplicate binding IDs. A missing required model blocks
startup. A resolver is valid only for that binding's Source during configuration. Never persist a
resolver or credential value in the revision.

For each active binding, the Proxy returns only the binding ID, environment name and placeholder
in `credentialProjections`. The runtime or the Proxy can issue the placeholder. The Worker verifies
the set and adds trusted account metadata. The Proxy cannot supply `account`.

Compute checks network and credential readiness separately before launch. Retain the
[Worker's write authorization](../../../docs/reference/drivers/credential-proxy.md#startup-write-dispatch)
for both configuration and activation. A successful write alone does not establish readiness.

## Interface changes

### APIs

No changes to the HTTP API. Keep the existing policy responses and restrictions, including
when OCC cannot read the active revision.

### IAM

No changes. Keep the [Source checks](../../../docs/reference/drivers/credential-proxy.md#iam)
at deployment and before release.

### Database entities

- In [`agent_revisions.admitted_spec`](../../../packages/occ/src/state/postgres-revisions.ts),
  remove `execution_admission` and use the shape above. Check the repository policy version on
  the policy itself. Preserve each revision's approved requests. Before converting a record,
  verify the Source owner, the delivery path and the one-to-one match between bindings and
  injection policies. Update the public-route constraint in the same transaction. It must
  compare public grants with every binding’s allowed requests. Reject inconsistent records.
  Keep retired revisions and stopped revisions with retired Gateway Sources as metadata only.
- In [`credential_sources`](../../../docs/reference/cheatsheets/database-entities.md#credential_sources),
  retain `token_service_instance_id`. Remove the constant `owner_capability` and the unused
  `driver_id` and `egress` columns.

### Driver contracts

Keep the [Credential Proxy Driver](../../../docs/reference/drivers/credential-proxy.md) and
its explicit Installation selection.

- **Prepare.** Before creating the Sandbox, Compute calls `deployProxy(context)`. The Proxy reads
  the deployment identity and policies from the revision. An integrated Proxy can return `{}`.
  Keep optional `proxyRouting` for a separate Proxy: endpoint, mandatory destinations and optional
  public trust bundle. Refuse routing that the Sandbox cannot enforce. Kubernetes Compute still
  rejects this result. Preserve cleanup by revision if preparation fails before a target exists.
- **Configure.** `configureDeployment(context, input)` takes `ConfigureInput` above. Remove
  `sharedProviderRef`. Neither bundled Driver accepts this locator. Native OpenShell finds the
  existing Provider through the verified Backend pairing and authorized Source without exporting
  its token.
- **Observe and remove.** Keep `getDeploymentStatus` read-only and `removeDeployment` scoped to the
  target or its selected bindings. Never act on a replacement Sandbox. Preserve the separate
  retirement requirements for withdrawal and static updates on Strands Box.
- **Update.** Keep `notifyCredentialUpdated` optional, but require it when delivery, verification
  or retry depends on it. A retry targets one revision on Box. Before updating an OCC-managed
  shared Provider, authorize every affected recipient. With native OpenShell custody, verify the
  Provider without rewriting it. An absent hook does not imply support for request-time retrieval.
- **Retire.** Require `retireSource(namespace, source, signal)` on the selected Proxy. Today
  [OCC](../../../apps/controller/src/composition/installation-config.ts) calls the concrete
  implementations. After detachment, the Proxy removes delivery copies or confirms they are
  no longer in use in the verified Namespace. Native OpenShell has no copy to remove. TokenService
  alone deletes the authoritative Source. Keep failed cleanup pending for retry. Installations
  without a Proxy still use TokenService directly.

[Compute](../../../packages/contracts/src/drivers/compute/index.ts) checks the Harness, authentication,
Source snapshots and required bindings in `validateExecutionAdmission` instead of accepting an
execution label. Remove the obsolete catalog argument to `validateHarnessAuth`. During
configuration, OCC passes the `builtin_codex` preset to `resolveHarnessConfiguration` so Compute
can distinguish OAuth from a static key before OCC creates the snapshot. A missing required
Proxy deployment must never select direct startup. Preserve supported Embedded OpenClaw and
Dedicated Codex startup, runtime and ServiceAccount authentication, and Stop before replacement
of a staged revision.

Remove `LegacyCredentialSource`, the `StoredCredentialSource` union and Gateway and Proxy Source
ownership branches. Compute and [Plugin](../../../packages/contracts/src/drivers/plugin/index.ts)
inputs use `CredentialSource`. Anonymous MCP discovery still accepts `null`.

## Simplifications

Keeping separate lists of bindings and injection rules would require readers to join them. Dropping the
Worker's binding list as well would lose the distinction between approved and withdrawn bindings.
Keep that list, but pass only IDs and scoped resolvers. This change needs no new service.

## Acceptance Criteria

Use the supported Agent API, PostgreSQL, Worker and selected Drivers. These are requirements
for implementation, not results of this proposal.

- **AC-1 — Admission.** An authorized operator deploys each supported startup and Proxy path.
  Reload the revision and verify the same delivery choice. Missing bindings, mismatched owners
  and unsupported Drivers block launch. Existing eligible prepared Git sessions still work.
  [Prepared Git](../../../packages/occ/src/state/postgres-repository-sessions.ts) refuses new
  sessions for retired revisions and those with Proxy delivery or a repository network policy.
  PostgreSQL must accept a disjoint public grant and reject one that overlaps a credential
  route. Policy editing permissions stay unchanged.
- **AC-2 — Withdrawal.** With [OpenShell](../../../tests/integration/postgres-staged-agent-credential-binding.test.ts),
  withdraw one optional Plugin Source, restart the Worker and retry. Verify the model still works,
  the withdrawn credential stays absent and an independently approved public request carries no key.
  On [Strands Box](../../../tests/integration/postgres-staged-strands-credential-binding.test.ts),
  verify withdrawal waits for runtime retirement. Try to configure the model without another
  admitted binding and verify that Box refuses before reading or writing credentials.
- **AC-3 — Recovery.** Lose the Worker claim or replace the Sandbox before the Worker authorizes
  a write. Verify the Worker refuses the write and cleanup leaves the replacement untouched.
  Retry a failed update and Source retirement. Verify that only the intended recipients change
  and deletion waits for confirmed cleanup.

Record these checks in the [implementation plan](../../plans/20261124-credential-design-1-0.md). Verify injection on real OpenShell and Strands Box
runtimes with authorized credentials. Stored state and readiness alone do not prove which requests
carried a credential.
