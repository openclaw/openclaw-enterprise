---
status: Proposed
implementation_status: Not implemented
author: EmilienM
---

# Proposal: Limit a model Credential Source to named models

- **ID:** RFC-20261214-source-model-allowlist
- **Created:** 2026-12-14
- **Last updated:** 2026-12-14
- **RFC PR:** [PR 8773](https://github.com/openclaw/openclaw-enterprise/pull/8773)
- **Related:** [issue 8772, the feature request](https://github.com/openclaw/openclaw-enterprise/issues/8772), [RFC-0034: Reusable model providers](0034-reusable-model-providers/index.md), [managed static Sources](../../docs/reference/credential-sources/managed-static.md), [Credential Proxy contract](../../docs/reference/drivers/credential-proxy.md)

<a id="problem-and-decision"></a>

## Summary

The owner of a static model Credential Source can list the model IDs that Agents may use with it. OpenClaw Control Plane (OCC) then refuses to save or deploy an Agent whose Configuration can select another model with that Source. A caller who can only operate the Source cannot widen the list. The list controls what OCC deploys. It does not limit the requests that code in the Sandbox sends through the credentialed route, and the reference must say so.

## Motivation

A team shares one API key for an OpenAI-compatible model gateway that serves many models. The team wants every Agent to use that key with only a few of those models, for example to control cost.

Today a Source approves a request route only. Its preset or [Static Template](../../docs/reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints) names the method, host, port and path, so any model ID on that route passes. The [current guidance](../../docs/reference/drivers/kubernetes-compute/model-provider.md#keep-team-credentials-separate) leaves the model decision to the gateway.

OpenClaw Enterprise (OCE) can already restrict models in the Agent Configuration, through the provider catalog and `agents.defaults.modelPolicy.allow` ([resolver](../../packages/occ/src/configured-harness.ts)). That control belongs to the Configuration author. A caller with Configuration `create` in the Namespace and `operate` on the Source can save a second Configuration that names any model at the same base URL, and deploy with it. The key holder cannot state which models the key is for.

<a id="scope"></a>

## Goals

- **G1:** The Source owner sets, changes and removes the list with the existing Source permissions.
- **G2:** OCC refuses Agent save, provisioning and deployment when the Configuration can select a model outside the list. The refusal comes before credential delivery or any workload change.
- **G3:** The Configuration that OCC admits limits OpenClaw's model selection (`/model`, session overrides and `--model`) to the list. OCC does not check the running Gateway after deployment.
- **G4:** The reference states what the list does not enforce.

## Non-goals

- Checking the model in each request at Credential Proxy. See [the enforcement limit](#enforcement-limit).
- Named Model Providers and the Console model picker, which [RFC-0034](0034-reusable-model-providers/index.md) owns.
- Quotas, budgets and usage reports for each model.
- Codex account Sources (`codex-pat` and built-in Codex login).

<a id="design"></a>

## Proposal

### The list belongs to the Source

A static Source gets an optional `allowedModels` field: 1 to 256 unique model IDs, with at most 4,096 bytes in total so that one audit event can hold the list. An ID follows the ID rules of the [Model Provider catalog](../../packages/contracts/src/api/model-providers.ts) and cannot contain `*`. A model ID is the part of a Configuration reference after the first `/`. For `openai/team-small`, the ID is `team-small`. A Source without the field keeps the current behavior.

OCC accepts the field on a static Source that uses the `openai` preset or a Static Template. It refuses the field on every other Source: another type, the `codex-pat` preset, or a static Source with no preset and no Template. Interceptor model delivery accepts only such a plain key ([check](../../packages/contracts/src/harness-auth.ts)), so it cannot use a list. OCC also refuses a preset change that would leave a list on a Source that cannot have one.

The caller sets the field at registration with `credential_source:create` and changes it with `credential_source:update`. An Agent creator or deployer needs only `credential_source:operate`, which gives no right to change the list. OCC keeps the field in its catalog. TokenService keeps custody of the key and does not receive the list.

At registration, the TokenService Driver creates the Source row in its own transaction. OCC then writes the list in the transaction that already binds the creator and records the audit event ([registration](../../packages/occ/src/managed-credential-sources.ts)). If that transaction fails, the Source exists with no list and no creator binding, and a principal with Namespace-wide `operate` can use it without a limit. Closing this window needs a Driver contract change.

OCC accepts a list change while Agents use the Source, because the change alters no delivered credential and no installed policy. A list change is its own request: OCC refuses a PATCH that combines it with credential material or lifecycle settings, as it does for a preset change. The new list applies to every later admission, which includes a queued provisioning request. An Agent revision keeps the Configuration version that OCC admitted, so a running Agent keeps its models until someone redeploys or stops it. This matches how a [Template change](../../docs/reference/credential-sources/managed-static.md#register-a-source) treats existing revisions.

### OCC checks the Configuration at admission

Deployment admission already reads the Agent's model Source when it admits Harness authentication ([admission](../../packages/occ/src/agent-deployment-admission.ts)). When that Source has a list, admission adds two rules. They run for staged delivery and for startup delivery, where OCC does not compare a saved route.

1. Every model selection in the Configuration must be an exact `provider/model` reference that names a listed ID. OCC refuses a bare name, an alias or a wildcard, because it cannot compare them with the list. A Source has no provider of its own. The provider must be the one that the Agent's Harness authentication serves, which is the primary model's provider. On the Codex Harness, it can be `codex`. The selections are every model setting that the [Kubernetes Configuration rules](../../docs/reference/drivers/compute-admission.md#kubernetes-compute) find, `models` policy keys, `modelPolicy.allow` entries, and the provider's catalog rows.
2. `agents.defaults.modelPolicy.allow` must be set and not empty. Without it, the admitted Configuration leaves `/model`, session overrides and `--model` open to other models.

Provisioning runs the same rules. So do Agent create, its preflight, and an Agent update that changes the Source or the Configuration. Configuration save does not: a Configuration has no Source until an Agent selects both. An edit to a Configuration that an Agent already uses is therefore first checked at the next deployment.

A refusal returns `409 RESOURCE_CONFLICT`. The message names the setting. Like other [admission messages](../../docs/reference/drivers/compute-admission.md), it does not print the refused value or the list. A list that changes between Agent save and deployment is caught at deployment.

<a id="enforcement-limit"></a>

### What the list does not enforce

Credential Proxy substitutes the key when the caller, destination, operation and header match the saved rule ([contract](../../docs/reference/drivers/credential-proxy.md#interface)). It does not read the request body. On OpenShell and Strands Box, a model route is open to every process in the Sandbox. A tool that the Agent runs can send a request with any model ID to the approved route, and the Proxy adds the key. With Embedded OpenClaw or direct startup delivery, the Agent holds the key itself.

The list therefore limits the Configuration that OCC admits and deploys. It does not limit what the key can do or spend. OCC does not add the list to `injectionPolicies`, because Drivers must reject a rule they cannot enforce ([architecture](../../docs/design/credential-proxy-architecture.md)). When the limit must hold against code in the Sandbox, the gateway must restrict the key.

The list also does not follow native edits. With [Gateway managed mode](../../docs/reference/agents/gateway-managed-mode.md) off, Kubernetes gives the Gateway a [writable copy](../../docs/reference/drivers/kubernetes-compute/managed-native-configuration.md) of its configuration. An authorized Gateway admin can change the model policy in that copy, and OCC runs no admission check on it. Pod replacement or a new deployment restores the admitted Configuration.

### Architecture

Solid arrows are implemented. Dashed arrows are proposed.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Owner["<b>Source owner</b><br/>Holds the key"]
  Source["<b>Credential Source</b><br/>Route approval<br/>and allowedModels"]
  Deployer["<b>Deployer</b><br/>Operates the Source"]
  Admission{"<b>OCC admission</b><br/>Route approved?<br/>Models listed?"}
  Revision["<b>Agent revision</b><br/>Saved Configuration<br/>and route rules"]
  Tool["<b>Sandbox process</b><br/>Sends any model ID"]
  Proxy["<b>Credential Proxy</b><br/>Matches route and header<br/>Does not read the model"]
  Gateway["<b>Model gateway</b><br/>Decides what the key<br/>can use"]
  Owner -.->|sets allowedModels| Source
  Deployer -->|deploys Agent| Admission
  Source -->|route approval| Admission
  Source -.->|allowedModels| Admission
  Admission -->|admits| Revision
  Revision -->|installs route rules| Proxy
  Tool -->|request| Proxy
  Proxy -->|adds key on a match| Gateway
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class Owner,Deployer,Gateway actor
  class Source,Revision state
  class Admission gate
  class Tool,Proxy operation
  linkStyle default stroke:#8B949E,stroke-width:1px
```

## Interface changes

### APIs

| Change  | Operation                                                               | Behavior and contract change                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Changed | `POST /namespaces/:namespaceId/credential-sources`                      | Static registration accepts optional `allowedModels` ([body](../../packages/contracts/src/api/token-service-sources.ts)). OCC checks it before TokenService takes custody and returns `400` when the Source cannot have a list. |
| Changed | `PATCH /namespaces/:namespaceId/credential-sources/:credentialSourceId` | Accepts `allowedModels` as a list or `null` to remove it. The Source can have Agent references. Returns `409` when the Source cannot have a list or the request also changes other fields.                                      |
| Changed | Source GET and list                                                     | Return `allowedModels` when set.                                                                                                                                                                                                |
| Changed | Agent create, preflight, update, provisioning and deployment            | Return `409 RESOURCE_CONFLICT` when the Configuration breaks the two admission rules.                                                                                                                                           |

### IAM

No changes. The field uses `credential_source:create`, `update` and `read`. Deployment still needs `credential_source:operate`.

### Database entities

| Entity               | Change                                                                                                                          | Persistence semantics                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `credential_sources` | Nullable `allowed_models` list. A constraint requires a Source that can have a list, and a list within the limits of the field. | OCC writes it when it completes registration, or in the PATCH. The Source audit event records the new list. |

### Driver contracts

No Driver receives or enforces the list. `StaticSourceRegistrationInput` in the [TokenService contract](../../packages/contracts/src/drivers/token-service/index.ts) does not carry it, which is why the field is not a key of the Source `config` that the Driver reads. One shared type changes: the static Source that `createSource` and `updateSource` return gains an optional `allowedModels` member. OCC owns that member, and TokenService Drivers do not set or read it. The Credential Proxy and Sandbox contracts keep their request rules.

## Simplifications

The simplest answer needs no change: restrict the key at the gateway, put `modelPolicy.allow` in a shared Configuration, and let only operators write Configurations. It is the only answer that holds against code in the Sandbox. It fails when the gateway cannot scope a key, or when teams must write their own Configurations with a shared key. This proposal covers those two cases.

No infrastructure simplifications.

## Acceptance Criteria

Each criterion runs through the production API with PostgreSQL and the selected TokenService, in the existing integration lane for [staged credential bindings](../../tests/integration/postgres-staged-agent-credential-binding.test.ts) or the Agent workflow test that the plan selects.

- **AC-1 (G1):** Given a caller with `credential_source:create`, when the caller registers a static Template Source with `allowedModels`, then GET returns the list. A caller with only `operate` gets `403` on a PATCH that changes it. OCC refuses a list on a `codex-pat` Source and on a static Source with no preset and no Template.
- **AC-2 (G2):** Given that Source and a Configuration whose primary, fallback, catalog row or `modelPolicy.allow` entry names an unlisted ID, when a deployer saves or deploys the Agent, then OCC returns `409`, names the setting, admits no revision and delivers no credential. This holds for staged delivery and for startup delivery.
- **AC-3 (G2):** Given a Configuration whose selections are all listed, when the deployer deploys, then OCC admits the revision with the same route rules as today.
- **AC-4 (G3):** Given a Configuration without `agents.defaults.modelPolicy.allow`, or with a wildcard entry, when the deployer deploys with the Source, then OCC returns `409`. With an exact list, the Configuration saved in the admitted revision has that list unchanged. This criterion checks the admitted Configuration. No criterion checks model selection in a running Gateway.
- **AC-5 (G1, G2):** Given an Agent with an active revision, when the owner removes its model from the list, then OCC changes no revision and no queued work, and the next admission of the same Configuration returns `409` for the list. With startup delivery, that is the next deployment. With staged delivery, it is the deployment after Stop, because OCC already refuses to replace an active staged revision.
- **AC-6 (G4):** The managed static Source reference states the enforcement limit beside the field. Verify by review. A real-runtime check that an unlisted model request still receives the key is not required.

## Delivery and verification

1. Add the field, the column and its constraint, and the API schema. Regenerate the API reference. Confirm that the audit event for a list of the largest size fits the 8,192-byte audit row, and lower the limit if it does not.
2. Move the inventory of model settings from the Kubernetes Compute Driver module into OCC, so that both use one copy. Add the two rules to deployment admission, then to Agent save and provisioning. Extend the integration test for AC-1 to AC-5, with one startup delivery case.
3. In a later change, add the list to the Console: the Create Credential Source dialog, the Credentials table, and a new edit action (the Console has no Source detail view). Create Agent must also write `agents.defaults.modelPolicy.allow` when the selected Source has a list. Until then, rule 2 refuses a Console-created Agent unless the user adds that setting to the Configuration JSON. Include Storybook evidence.
4. Update the [managed static Source reference](../../docs/reference/credential-sources/managed-static.md), the [model provider reference](../../docs/reference/drivers/kubernetes-compute/model-provider.md#credential-destination-authorization), and the API and database cheat sheets.

Nothing has run. No criterion is verified.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

The key is what the gateway bills and entitles, so the Source that holds the key is the natural owner of the list. Two keys for the same gateway can have different lists without a second Template.

- **Put the list on the Connection Template.** An Installation administrator owns a Template, and many Sources share it. Two teams with different entitlements at one gateway would need two Templates for the same destination.
- **Use the Model Provider catalog from RFC-0034.** The catalog says what an endpoint offers to the Installation. It does not say what one key is for, and its API returns `501` today. The two can work together: admission would require a model to be in both.
- **Check the model at Credential Proxy.** This is the only alternative that holds against code in the Sandbox. It needs a body condition in the request rule, which changes the Credential Proxy and Sandbox Driver contracts, and each runtime must match a JSON field before it substitutes the key. Whether OpenShell can do that is not verified. The retired [credential-egress Driver](../../docs/reference/credential-sources/protected-inference.md) checked the model in this way.
- **Set one list for the Installation in startup configuration.** It cannot differ between keys, and each change goes through the startup configuration.

## Unresolved questions

- **Is an admission rule worth accepting without request-time enforcement?** The credential design maintainers decide. If the answer is no, the Credential Proxy alternative comes first, and it needs its own Driver contract RFC.
- **Should a PATCH that narrows the list report the Agents whose current revision uses a removed model?** The Source owner has no other way to find them. The implementer must also trace how an automated redeploy, such as an image upgrade, reports the refusal. Maintainers decide. The rule that running revisions keep their models stays.
- **Does `modelPolicy.allow` in the admitted Configuration also limit model selection in Dedicated Codex?** G3 names OpenClaw's selection paths only. The implementer must verify Codex before the plan claims G3 for it.
- **Should a static Source with no preset and no Template accept a list?** That would cover interceptor delivery. Maintainers decide.
