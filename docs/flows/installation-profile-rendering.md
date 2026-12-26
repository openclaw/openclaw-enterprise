---
created: 2026-09-28
updated: "2026-12-22"
last_updated_session: "authoring-run/04c1febe-c997-49dc-bb2e-e1feb3268b8c"
---

# Installation Profile Rendering Flow

## Overview

An operator passes a profile, JSON inputs, and output directory to
`scripts/render-installation-profile.ts`. The renderer validates inputs, resolves omitted
hosted Codex destinations, and writes paired Helm values, Installation YAML, and
preflight. This flow ends at those files. Operators still prepare and verify the deployment.

## Entry Points

- Trigger: `node scripts/render-installation-profile.ts --profile openclaw|codex|stock-box --input <json> --out-dir <dir>`.
- Source: `scripts/render-installation-profile.ts:runInstallationProfileCli`,
  and `scripts/render-installation-profile.ts:buildRendered`.
- Assumptions: The caller runs from the repository root with installed
  dependencies, a trusted profile under `deploy/profiles/`, and site inputs that
  contain no plaintext credentials.

## Flow

```mermaid
graph TD
  A["Operator invokes renderer"] --> B["Parse profile, input path, and output directory"]
  B --> C{"Profile is openclaw,<br/>codex or stock-box?"}
  C -->|No| X["Exit before reading input"]
  C -->|Yes| P{"Input shares a generated file identity?"}
  P -->|Yes| Q["Refuse without changing existing files"]
  P -->|No| R["Clear prior generated files and preflight"]
  R --> D["Load profile and site JSON"]
  D --> E["Reject unsupported sections and fields"]
  E --> F["Build objects and validate consumed inputs"]
  F --> G{"Any errors?"}
  G -->|Yes| H["Write preflight.json with ok:false"]
  G -->|No| J["Render YAML"]
  J --> K["Write values.yaml and installation.yaml"]
  K --> L["Write preflight.json with prerequisites and next steps"]
```

## Execution Trace

### 1. Parse arguments and select the profile

`scripts/render-installation-profile.ts:parseArgs`

Direct Node execution runs the CLI. Importing the module exposes the renderer
and its refusal type without running the command.

`parseArgs` accepts `--profile`, `--input`, and `--out-dir`; other flags fail
before output. The profile is required. JSON supplies
the release name and namespace for Helm and Installation settings.

Before cleanup, the renderer compares the input file identity with each of its
three output files. It refuses a shared file, including directory aliases,
symbolic links, and hard links, without deleting or replacing existing files.
Choose another input filename or output directory.

After this check, the renderer removes prior `values.yaml`,
`installation.yaml`, and `preflight.json` before loading input. Unreadable or
malformed JSON cannot leave stale deployment files or success reports; other
files remain untouched.

### 2. Load profile and site input

`scripts/render-installation-profile.ts:readProfile`

`deploy/profiles/` supplies profile identity and PluginDriver selection. JSON
supplies site images, domains, CIDRs, Secrets, and repository registry names.
Rendering does not resolve hosted provider addresses.

### 3. Validate every supplied input

`scripts/render-installation-profile.ts:buildInput`

Closed sections reject unknown fields, including unused readiness flags;
OpenClaw rejects Codex-only inputs.

The renderer does not enroll credentials. Codex preflight directs operators
to select an account Source for hosted discovery and a static Source for
direct model startup. Only `codex.managedServiceAccounts` enables optional
managed issuance.

Preflight enforces Helm's lowercase release-name syntax and 53-character limit
for `controlPlane.releaseName`. `controlPlane.namespace`, optional
`controlPlane.envoyNamespace`, `controlPlane.apiClients[].namespace`, and
`controlPlane.dns.namespace` are DNS labels of at most 63 characters: no dots,
slashes, or uppercase. Compute applies the same rule to `gatewayNamespace` and
`envoyNamespace`; the chart to `gatewayRouting.envoyNamespace`, `api.clients`,
and `dns`. NetworkPolicies select peers by Namespace-only
`kubernetes.io/metadata.name`; invalid names fail preflight.

`buildRendered` requires the literal `sha256` algorithm and 64 lowercase
hexadecimal characters for `controlPlane.controllerImage`, `runtime.image`, and
enabled `repository.image`. All three must also pass `imageReferenceProblem`
(`packages/occ/src/image-reference.ts`), a port of the Kubernetes reference
parser that Compute, the chart and the image tools share: a reference Kubernetes
refuses to pull, such as an uppercase repository path, fails, and an IPv6
registry host passes.

Noncanonical digest casing adds a field-specific diagnostic; the final error
branch writes only `preflight.json`, leaving no deployable artifacts.

`controlPlane.clusterName` uses the chart/bootstrap `installation.name` rule:
1–200 characters, without edge whitespace, control characters, or line/paragraph
separators.

Preflight applies downstream contracts for IPv4 CIDRs, native-admin hostnames
and shared cookie parent (not a public suffix under `tldts`), Google hosted
domains, GatewayClass, gateway API key, database CA, ChatGPT admin and sign-in
Secrets, gateway StorageClass, repository ConfigMap, Secret and Service names,
and paired metrics selectors. Invalid values fail preflight.

`scripts/render-installation-profile.ts:renderOidc` accepts flat settings or
[one to eight named providers](../reference/settings/oidc.md#multiple-oidc-providers).
It checks keys, labels, enrollment and callback selection. `signInCredentials`
checks Google and OIDC Secret references. The client ID and secret must use
different keys after defaults. Named providers require explicit Secret names.

`dedicatedSecrets` refuses bootstrap, ChatGPT admin, database CA, gateway API key,
sign-in and repository Secret collisions with `occ-installation-startup`, `occ-database`,
`occ-auth`, generated Gateway Secrets (`chartGatewaySecretNames`), enabled
collector Secrets, or earlier listed Secrets. Only the two public CA Secrets
may share.

`scripts/render-installation-profile.ts:nodeSelector` checks
`controlPlane.nodeSelector`, `runtime.nodeSelector` and
`runtime.gatewayNodeSelector` against the chart's
Kubernetes label-key and label-value rules (values may be empty). Compute copies
the runtime selectors into Pod specs, where Kubernetes applies the same rule.
Invalid placement labels fail preflight without deployment files; legal YAML
lookalike values remain strings. `peerSelector` applies Compute's `validatePeer`
rule to DNS, API client and metrics scraper selectors. Both selector kinds use
Kubernetes label keys and values, including empty values. Their qualified
prefixes and bootstrap credential Secret names are DNS subdomains of at most 253
characters total, without a per-segment cap. Namespace names and unqualified
label names/values retain their 63 limit. The chart checks peers only for nonempty maps. Repository Backend IDs
follow their rule within 200 UTF-16 code units, as in the chart. After composing
all Backends, preflight also checks the startup rule that their IDs are unique.
A repository Backend cannot use `chatgpt-primary` when managed ChatGPT accounts
are enabled; that ID remains valid without the ChatGPT Backend. A collision
produces failed preflight without either deployment file.

### 4. Build Helm values

`scripts/render-installation-profile.ts:buildRendered`

`controlPlane.bootstrapCredentialsSecretName` selects
`bootstrap.credentials.secretName`. The renderer writes a Secret reference, not
credentials or storage. The operator must precreate this Secret before Helm
installation; upgrades do not require its projection.

`controlPlane.databaseCa.key` allows letters, digits, `.`, `_`, or `-`, at most
253 characters; neither `.` nor a `..` prefix. Thus `..ca.pem` and 254-character
keys fail preflight before Helm. Omission uses `ca.pem`.

`validateDatabaseCaMount` compares Linux destinations with the chart's active
mounts: Installation, worker runtime, bootstrap, gateway key and private gateway CA.
Relative, dot-segment and trailing-slash aliases collide too. Repository and
ChatGPT paths are reserved only when enabled; execution-cluster paths remain free.
Prepared Git also reserves `/etc/openclaw/prepared-repository`, including relative,
dot-segment and trailing-slash aliases, when repository credentials are enabled.
Without CA configuration no restriction applies; omission keeps
`/etc/openclaw/database-ca`. A collision adds a field-specific error and withholds
both deployment files. Noncolliding paths retain their supplied spelling.

The Helm values select the control-plane image, Better Auth base URL,
bootstrap administrator, database and cluster egress CIDRs, API client
selectors, DNS peer, metrics, native admin, private gateway routing, optional
ChatGPT Backend mounting, optional logging collector, and optional repository
credential sidecar. Gateway routing is always enabled. The renderer enables
native admin unless Google is configured. It rejects `controlPlane.github`.
`renderExternalSignIn` emits `auth.recoveryUserId` with Google or OIDC.
`toYaml` quotes ambiguous provider keys so Helm preserves them when it
[configures the API](local-password-authentication.md#3-construct-session-authentication).

Optional `controlPlane.trustedProxy` renders `api.trustedProxy`. Its CIDRs were
already checked in step 3 with the API's `parseCidr` rules
(`apps/controller/src/auth/client-address.ts`): a prefix of 1 through 32 for an
IPv4-mapped address, and no range that covers every IPv4 peer. Like the chart,
preflight also refuses a zone ID, which the API accepts.

The renderer copies `channels.excludedCidrs` to Compute's `network.excludedCidrs`.
`configureStockBox` sets `policy.networkPolicies: []`. This profile requires
the exclusions and disables managed channels. With [managed channel egress](channel-egress.md),
the renderer also supplies matching exclusions to Helm and `runtime.channelEgress`.
OCC reserves a listener and Compute assigns one per enabled Agent.

Repository values render only when the input explicitly sets
`repository.enabled: true`. The renderer copies `repository.serviceName` only when the input sets it, and only
when that name is a DNS-1035 Service label of at most 63 characters. The
chart's upgrade guard still requires an explicit current broker Service name,
and the same DNS-1035 check cannot fail after a successful preflight.

Helm merges `dns.podLabels` over the chart default `k8s-app: kube-dns`. When the
selector lacks `k8s-app`, `values.yaml` sets it to `null` so Helm deletes it.
`installation.yaml` keeps the exact selector: Compute does not merge, and the
profile schema accepts only string labels.

### 5. Build Installation startup YAML

`scripts/render-installation-profile.ts:buildRendered`

The Installation output selects Kubernetes Configuration, native IAM,
Kubernetes Compute, Kubernetes Secrets, Preset seeding, and the profile
PluginDriver. Compute settings consume the runtime image, DNS peer, trusted
proxy CIDRs, plugin-status proxy CIDRs, runtime
storage class, node selectors, and transport Secret prefix. For Codex, omitting
`runtime.codexSeccompProfile` uses the Pod's `RuntimeDefault` profile and adds a
preflight warning about sandbox compatibility. A supplied path adds a
node-installation prerequisite and is validated before rendering.
Admission-assigned Pod identities reject a supplied path.
The renderer refuses blank or absolute paths, backslashes, empty, `.`, or `..`
segments, and segments named `unconfined` before writing `installation.yaml`.
Optional `runtime.modelProvider.baseUrl` gets
Compute's endpoint rule. When optional
managed ServiceAccount inputs are supplied, it emits the ChatGPT Backend and a
matching ServiceAccount Driver; otherwise Codex Agents use the existing
`codex_pat` token path configured at Agent creation. If the chart-managed Slack
proxy is enabled, Compute receives the generated Service DNS URL and selector
for gateway-to-proxy egress; the chart grants API-to-proxy egress. Repository
opt-in adds the GitHub Backend, Repo Driver,
and worker peer expected by the broker sidecar.

The renderer writes the service-key Secret name to Helm
`gatewayRouting.private.apiKeySecretName`. It omits routing from the Installation.
[Startup](production-startup.md#3-run-helm-initialization) supplies the release
namespace and resolved Gateway name to Compute before Driver validation.

Optional `presets.includeDefaults` selects bundled Preset seeding and defaults
to `true`. Optional `presets.files` adds operator-selected JSON paths. Preflight
rejects a non-boolean `includeDefaults`, a non-list `files`, and empty or
non-string entries without reading files; controller startup resolves paths and
validates contents. Changes alter the Installation checksum.

`runtime.transportSecretPrefix` must produce the same DNS-safe name that
Kubernetes Compute startup requires: `<prefix>-<12 hex characters>`, at most
253 characters in total. Preflight checks that composed name before writing
Installation YAML. A trailing hyphen in the prefix remains valid; a trailing
dot does not, because the suffix would start a new label with a hyphen.

### 6. Write outputs and preflight

`scripts/render-installation-profile.ts:renderYaml`

On success, the renderer serializes a deterministic `installation.yaml`, hashes
those exact bytes with SHA-256, and sets `controlPlane.installationChecksum` in
`values.yaml` to that digest. It then writes `values.yaml`, `installation.yaml`,
and `preflight.json`. Helm reads values with YAML 1.1 rules, so the writer
quotes any string key or value that could resolve to a boolean, null, number, or
timestamp (for example a `no`, `on`, `1e3`, or `0x1f` label value) or that starts
with a YAML indicator such as `@`. Quoted strings escape DEL, C1 controls (Helm folds
U+0085 into a space and refuses the others), U+2028, U+2029, U+FEFF, U+FFFE and
U+FFFF; preflight refuses lone UTF-16 surrogates, which YAML cannot spell.
On validation failure, it writes only `preflight.json`
with `ok:false`, lists only that report in `outputs`, and exits nonzero.
Input-loading failures exit without a preflight report.

The preflight report lists warnings, external prerequisites, and the next
operator steps. It tells the operator to update the Installation startup Secret
before the Helm upgrade, so API and worker pod-template annotations roll when
startup-only configuration changes. The Slack proxy reads its configuration from its
Pod template. Removing the checksum annotation from a previously annotated proxy
triggers one rollout. Later Installation checksum changes preserve its Pod template.
The report does not claim live readiness:
Helm rendering, Secret creation, runtime proof, hosted discovery, Slack consumer
activation, and repository registry creation need separate evidence.

The [managed stock Box flow](managed-stock-box-profile.md) traces its required
selection, public defaults, admission fixture and staged bind/unbind checks.

## Debugging and Verification

- Run `node --test tests/integration/profile-renderer.test.ts` to exercise the
  CLI and inspect generated profile output.
- `tests/integration/profile-preflight-chart-parity.test.ts` runs trusted proxy
  CIDRs and client address headers, namespaces, node selectors, sign-in Secret
  names and keys, controller images, claim names, Backend IDs and free-text
  values through the renderer and `helm template`, plus the API parser or
  Compute where they apply. Named cases check quoted keys, literal dollar
  signs and dedicated Secret references.
- `tests/integration/sign-in-chart-parity.test.ts` checks rendered sign-in
  settings at API startup up to the database check. `tests/integration/oidc-ca-trust.test.ts`
  checks that a named credential Secret cannot supply shared CA trust.
  An installed upgrade and browser sign-in need separate verification.
- Inspect `<out-dir>/preflight.json` first. `ok:false` means required input is
  missing or supplied input is invalid; `values.yaml` and `installation.yaml` are
  intentionally absent.
- Preview chart validation without cluster changes with
  `helm template <release-name> deploy/helm/openclaw-enterprise --namespace <namespace> --values <out-dir>/values.yaml`.
  Use the input JSON’s `controlPlane.releaseName` for `<release-name>` and
  `controlPlane.namespace` for `<namespace>`.
- Startup-only input changes should change `controlPlane.installationChecksum`
  in `values.yaml` and the API/worker deployment pod-template annotations in
  Helm output.
- Check that the control-plane egress policy selects the API and worker, then
  verify **Load plugins**. Rendering alone does not prove catalog access.
- For runtime proof, continue through the production installation and Agent
  deployment guides. Rendered files alone do not prove native admin access,
  Codex sandboxing, hosted discovery, Slack connectivity, or repository
  credential recovery.

## Related docs

- [Render installation profiles](../guides/deploy/installation-profiles.md)
- [Production startup flow](production-startup.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Bundled PluginDriver implementations](../reference/drivers/plugin-bundled.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-22 21:34: Link managed stock profile validation. (authoring-run/04c1febe-c997-49dc-bb2e-e1feb3268b8c - 807e303c6a021e7f08022bc3b80d17068788cd17)

- 2026-12-22 18:59: Trace the accompanying stock transition controller comparison. (authoring-run/fc81c3b5-453f-48b7-911f-d1e22fbc1e8f - 75590c0222887222201b5f0631871bf980539bb4)

- 2026-12-15 00:32: Trace cluster exclusions and stock Box defaults. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - a31e11ea27c13d91d92e28043505f3c382ba7406)

- 2026-12-11 12:55: Trace the stock Box credential choice. (authoring-run/e01c7c2a-c020-46d7-b1c5-ab7adaa63ff7 - 5b82e4565f09bd1fd3b32401e9fef8bffed95316)

- 2026-12-07 11:29: Trace named OIDC profile validation and Helm settings in the accompanying changes. (authoring-run/e44b18d7-6a0c-46b9-ad0e-da9ada548502 - 37dba659b79972e34f26a18c7fb809e408b013cf)
- 2026-12-05 05:42: Explain when operators select Codex Sources. (authoring-run/1f50850f-8048-4393-8600-3deb7a52a3b5 - 4ee79c7f25f88d07c9a93c39a3d19b718457c843)
- 2026-12-03 16:46: Keep routing in Helm values. (authoring-run/bade3596-b567-40b2-8c73-884e186a2a89 - fce5826eed04134aa78562459aac4635bbd83cdd)
- 2026-11-24 10:41: Render unrestricted API and refresh Worker egress without provider CIDRs. (authoring-run/327102e0-6dec-42cc-b735-3c5cfe2874d3 - 219356409a900924f407bb247b6bc064710a218a)

- 2026-11-23 12:51: Match Helm preview name. (authoring-run/07352eb0-f0e9-4aa3-bbe2-6be9c96a1476 - 7ef4d08319f4ad8dfd1dd52473db764ccad53235)

- 2026-11-19 05:13: Replace the shared channel proxy setting with managed channel egress inputs. (authoring-run/64d7828e-4701-4e9c-8c92-0b3617945c7a - fc683cdfe9b73215d0503cdfaf7917f54be7f17e)

- 2026-11-18: Render `presets.includeDefaults` from site input, defaulting to `true`. (accompanying change)

- 2026-11-16 16:10: Reject bootstrap Secret collisions before emitting deployment files. (authoring-run/a92d5e93-e5c6-44c1-acf1-b4d08ee54a70 - 294c801cd)

- 2026-11-16 09:42: Trace the bootstrap credential Secret profile input in the accompanying uncommitted renderer change. (authoring-run/e8039d10-1e3b-41aa-82f2-0d2c709b421f - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-15 10:07: Align database CA mount preflight with prepared Git mounts. (authoring-run/75fd678f-12c9-4f7c-adde-d32a16f8c0cf - c1ece768d5d104dfd26b66ed2afeae0b059adaf8)

- 2026-11-14 16:48: Document the optional Codex seccomp path and its node prerequisite. (authoring-run/485a255a-c5ed-4f97-9b48-96738c7f19f4 - 4ecdd59c5a64f217f0b7fafdf7a034e74b890ffc)

- 2026-11-14 12:18: Run the installation profile command directly from its TypeScript source in the accompanying change. (authoring-run/b17203e9-337c-40cf-9a41-0139532525fe - f0bfd8b1834a7a07fc008fa822fed9035f12ffbe)

- 2026-11-14 13:26: Keep the public renderer entry point and point to its strict TypeScript owner in the accompanying change. (authoring-run/b8058a93-be93-46c4-a823-6c9397935811 - cc06a6ec22b7071dc7913086a0d891da53d8f8be)

- 2026-11-13: Document how Installation checksum changes affect the Slack proxy during chart upgrades. (authoring-run/6240a4c1-6718-4317-861f-b786ad5020b9, accompanying change)

- 2026-11-03 15:09: Document shared provider routing and separate destination authorization. (authoring-run/4d0e1a9c-b86a-4b59-be3e-d4306d5da9fc - 47e0e95df)

- 2026-10-28 20:25: Refuse input/output file collisions before cleanup in the accompanying change. (authoring-run/ebaa9b91-58b3-47dc-97d9-ad103250247d - 420d76bcbd15dcd3644e474d413484c35ce22797)

- 2026-10-19 04:34: Preserve Backend ID checks and upstream CA mount alias rules in the ordinary main merge. (authoring-run/4a78d437-454c-4401-81af-914631ec80fd - 839abfa1235847cdd0b2a9a31ae9212f560fe985)

- 2026-10-18 14:40: Compare database CA mount destinations with Helm. (authoring-run/01a10a81-070c-7aa3-97d0-fbce8f285d4d - bcf4fbcf0)

- 2026-10-17 17:55: Refuse composed Backend ID collisions before deployment files are written. (authoring-run/e4102058-8f0c-46a5-9b80-14c6ba6d7801 - 7b3a70b371fd914540fbc05e3a8080b2bbb1dd6d)

- 2026-10-13 16:26: Merge current profile validation while retaining hosted discovery DNS snapshots and explicit network policy inputs. (authoring-run/1e1d633d-329d-462f-b077-6cb27c43a6e4 - da72ecf45a0989b857fd7f05d8238a38a979eb64)

- 2026-10-11 18:12: Validate sign-in and ChatGPT admin Secret references before rendering deployment files. (authoring-run/a792f860-0966-4b83-8955-7d864ba96f61 - ec6d41d1ac7f4cbe889ff7cdf45b60ebef99ffb7)

- 2026-10-10: Public CA Secrets may share one Secret, as in the chart.

- 2026-10-10: One `dedicatedSecrets` rule replaces the sign-in, gateway API key and credential Secret checks and adds the database CA Secret.

- 2026-10-10: Refuse gateway API key Secret names that Kubernetes refuses.

- 2026-10-11: Refuse Gateway StorageClass, repository ConfigMap and Secret, database CA Secret, and ChatGPT admin Secret names that Kubernetes refuses.

- 2026-10-10 02:33: Merge current main while retaining selector owners and Kubernetes DNS-subdomain parity. (authoring-run/c4350829-13f6-40e0-902f-9d96e622a27c - db4ccbdea96a752cd99a66cf4cf02c195f5fe3ba)

- 2026-10-10 01:15: Retain the CA mount and incoming peer-selector changelog entries when merging the latest main at maintainer request. (authoring-run/2a354440-5009-424f-8f64-47a48128bd1c - 0ebf6ef99f547dab45923cf459bf96242723e845)

- 2026-10-10 00:58: Merge current profile preflight rules while retaining database CA mount validation and its independent parity coverage. (authoring-run/3bc71672-b18b-4cc7-9189-6d0d77957cc4 - ba439186dbd131073c038eba4645d255cc8c128b)

- 2026-10-10 00:30: Match Kubernetes DNS-subdomain limits in the accompanying setup validation change. (authoring-run/4a617af9-0745-4870-a679-848dba61de53 - 3e34cc0f4b469d29fc79d2c10a33f87a0921ee47)

[Installation Profile Rendering documentation history](installation-profile-rendering/history.md) preserves the older dated entries.
