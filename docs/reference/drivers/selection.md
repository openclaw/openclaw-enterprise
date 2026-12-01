# Drivers quickstart

<span id="driver-selection-and-package-contracts"></span>

Select Drivers in the Installation configuration to choose where OCC stores
configuration, authorizes operations, and runs Agents. Only the Installation
operator can select Drivers, add controller dependencies, or publish controller
images; individual Agents cannot choose implementations.

## Choose a bundled Driver

1. Use bundled Kubernetes Compute and Kubernetes Secret for a new Installation
   or for [local Agent deployment](../../guides/quickstart.md). The
   [production Installation example](../../guides/deploy/production-installation.md#configure-the-installation)
   shows a complete YAML document with the required OCC and Driver settings.
   If you need embedded OpenClaw on existing Linux hosts with credentials
   supplied on those hosts, start with [SSH Compute](ssh-compute.md) instead.
2. Select the required Configuration, IAM, Compute, and Secret implementations.
   The table lists each capability and its allowed choices. Omit optional
   Sandbox, TokenService, ServiceAccount, Plugin, and Repo selections
   unless you need them. For managed Agent credentials, select TokenService
   with a Sandbox registration that provides native Credential Proxy delivery.
3. Set `OCC_CONFIG_PATH` to the absolute path of that trusted YAML and select
   `NODE_ENV=development` or `NODE_ENV=production` explicitly. Run the API and
   worker with the same file and controller image. Follow the
   [deployment guide](../../guides/deploy.md) for the chosen environment.
4. Verify the Agent on the selected Driver. On Kubernetes,
   [verify the Agent's model response](../../guides/operate/model-verification.md).
   On SSH, follow the [host-managed credential requirements](ssh-compute.md#credentials-and-supported-boundaries)
   and send a model request through the host's configured gateway or channel;
   the Kubernetes verification commands do not apply. OCC startup or gateway
   readiness alone does not prove the Agent can use its model.

Default Docker or Podman Compose runs a development control plane, but its
Docker Compute Driver rejects new Agents' authentication.
The OpenShell development path remains experimental and unqualified; see its
[qualification requirements](openshell-sandbox.md#qualification-contract).

## Supported selections

Without `package`, trusted Installation YAML selects bundled Kubernetes Configuration
and native IAM. Packageless Compute selects [SSH Compute](ssh-compute.md) for
`compute-ssh` and Kubernetes for all other IDs, including the default
`compute-kubernetes`. Compose development without YAML selects filesystem
Configuration, native IAM, Docker Compute, and no SecretDriver. Operators can
select installed IAM, Compute, Configuration, or Sandbox packages in trusted YAML
in either mode.

| Capability                  | Shared contract                                                             | Selection boundary                                                                                                                                                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `configuration`             | [ConfigurationDriver](configuration.md)                                     | Required in Installation YAML; bundled Kubernetes or installed package.                                                                                                                                                                                                                    |
| `channel`                   | [ChannelDriver](channel.md)                                                 | Optional bundled `slack-channel`; see [Channel Driver selection](channel.md#installation-selection).                                                                                                                                                                                       |
| `iam`                       | [IAMDriver](iam.md)                                                         | Required in Installation YAML; bundled native IAM or installed package.                                                                                                                                                                                                                    |
| `compute`                   | [ComputeDriver](compute.md)                                                 | Required in Installation YAML; bundled Kubernetes, bundled SSH, or installed package.                                                                                                                                                                                                      |
| `secret`                    | [SecretDriver](secret.md)                                                   | Required in trusted Installation YAML, including SSH; bundled Kubernetes only.                                                                                                                                                                                                             |
| `sandbox`                   | [SandboxDriver](sandbox.md)                                                 | Optional; bundled OpenShell or installed package, and currently requires bundled Kubernetes Compute.                                                                                                                                                                                       |
| `credential_proxy_delivery` | [CredentialProxyDriver](credential-proxy.md#interface)                      | Selected with TokenService and an advertising Sandbox registration. No separate YAML setting.                                                                                                                                                                                              |
| `token_service`             | [TokenServiceDriver][token-service-contract]                                | Optional `occ` with Installation-private Secret storage, or `openshell` for the [development preview](../credential-sources/managed-static.md#preview-openshell-custody). OpenShell uses `{}`. OCC optionally selects [Vault private custody](vault-private-store.md) with `privateStore`. |
| `credential_proxy`          | [LegacyEgressProxyDriver](credential-proxy.md#legacy-protected-egress)      | Deprecated and pending removal. Its special protected metadata and repository exchanges are retired from 1.0; do not select it for new workflows.                                                                                                                                          |
| `service_account`           | [ServiceAccountDriver](service-account.md)                                  | Optional bundled ChatGPT Backend member; no installed-package selector.                                                                                                                                                                                                                    |
| `plugin`                    | [PluginDriver](plugin.md)                                                   | Optional: `occ-plugin`, `codex-plugin`, or both, by Harness.                                                                                                                                                                                                                               |
| `repo`                      | [RepositoryPolicyDriver](../repository-credentials.md#repo-driver-contract) | Optional bundled GitHub Backend member; use Source-backed native Git for managed Agent credentials.                                                                                                                                                                                        |

[token-service-contract]: ../../../packages/contracts/src/drivers/token-service/index.ts

Credential Gateway (`credential_gateway`) and Credential Refresh
(`credential_refresh`) selections are retired and unsupported. Enroll managed
credentials through TokenService instead.

With OCC TokenService, an installed Sandbox package can return one registration
for `sandbox` and `credential_proxy_delivery`. Select the package under
`drivers.sandbox` and set `drivers.token_service.id` to `occ`. No separate
delivery setting is needed. New staged credential deployments still require
the bundled OpenShell policy check. To retire delivered Source copies, OCC
needs the OpenShell Credential Proxy and the Sandbox placement.

Installed packages run unsandboxed with control-plane authority and
access to controller credentials, database state, and Kubernetes identity.
OCC asks selected IAM to authorize operations, but malicious IAM can disregard
persisted policy and malicious Compute can violate workload isolation. Operator
review of installed code is the security boundary; lockfile integrity does not
establish publisher trust.

SSH supports embedded OpenClaw on preprovisioned Linux hosts using
operator-managed runtime credentials. Kubernetes-only production image, Codex
runtime, and projected-credential checks apply only to bundled Kubernetes Compute. `drivers.sandbox` with `compute-ssh` fails startup;
OCC Secret delivery to SSH hosts is unsupported even though the Installation
contract still requires the Secret selection.

<a id="select-a-protected-sender"></a>

## Legacy protected sender selection

The `credential_proxy` selection belongs to the deprecated legacy
credential-egress Driver and is pending removal. Its protected metadata and
repository exchanges are retired from Credential Design 1.0. Use TokenService
and native `credential_proxy_delivery` for new managed workflows. The [prepared Git sender](../repository-credentials/prepared-native-git.md)
is a separate no-Sandbox path.

For an existing qualified deployment, consult the
[release-specific sender configuration](https://github.com/openclaw/openclaw-enterprise/blob/691409b2130052b4403d396dd91c7f20b468cd47/docs/reference/drivers/selection.md#select-a-protected-sender).
Do not configure a new installation on this path.

<a id="supply-protected-git-credentials-with-helm"></a>

### Retain existing protected Git custody

Before changing an existing protected deployment, stop admissions and settle
accepted sessions with their original owner. Do not infer settlement from a
Worker rollout. Consult the
[release-specific legacy configuration](https://github.com/openclaw/openclaw-enterprise/blob/691409b2130052b4403d396dd91c7f20b468cd47/docs/reference/drivers/selection.md#supply-protected-git-credentials-with-helm)
only when needed to retire an existing installation.

## Backend membership

An Installation-scoped [Backend](../backends.md) groups an authenticated
client with exact related Driver selections. `backend[].drivers` owns
membership, and composition injects the Backend into the concrete member.
The generic Driver contract has no Backend identity field. All declared members
are required and must match the selected registry `(capability, id)`. The bundled ChatGPT Backend requires its selected
ServiceAccount Driver; the bundled GitHub Backend requires its selected Repo
Driver. OpenShell requires its Sandbox Driver. A deprecated protected-egress
`credential_proxy` Backend member must match the selected legacy Proxy until that path is removed. An
OpenShell `token_service` Backend member must match the selected OpenShell
TokenService preview. There is no per-Agent Driver selection.

Runtime Backend injection is limited to those bundled Drivers; installed
packages keep the factory arguments below, and Backend loading or injection into
them is deferred.

## Configuration definitions and discovery

Each selected implementation supplies a serializable `configurationSchema` and
synchronous `validateConfiguration(input)` semantic checks. The platform checks
plain JSON against the schema, then passes an isolated frozen copy to the Driver.
The callback returns `readonly ErrorDetail[]`: empty means success; malformed
results or throws fail closed. It cannot replace configuration. Admission returns
the original input; previews use `ConfigurationResult<T>`.
Independent constructors perform their own admission.

Use JSON Schema 2020-12, or omit `$schema`. The installed TypeBox evaluator and its
meta-schema check registration; unknown formats and unresolved references are
refused. Validation does not coerce, insert defaults, strip fields, perform I/O,
or transform submitted values. Diagnostics use JSON Pointer paths,
uppercase codes, and safe messages. The platform returns at most 32 errors;
submitted secrets and sensitive dynamic keys never belong in diagnostics.

Composition registers startup as `(capability, driverId, installation, startup)`.
An implementation can also export `configurationContributions`, with a stable
`scope` and `key` on each definition. `startup` is reserved. Unknown scopes,
duplicate identities, unsupported schemas, and missing resource-owner bindings
fail registration. The current runtime binding is Sandbox
`(agent, sandbox-network-policy)`; its owner is
[SandboxPolicy](../sandbox-policies.md). The Configuration Driver still owns
native configuration rendering. The registry introduces no persistence layer.

Administrators inspect values in **Settings → Installation
Driver configuration** or `GET /installation/driver-configurations`.
`startupConfiguration` serializes accepted input with `configurationSchema`
before construction. Unmarked values remain visible.
Drivers mark confidential fields and blocks `writeOnly: true`; serialization
replaces each marked subtree with `[redacted]`, including its keys. Across
references and branches, any true annotation wins, including ambiguous alternatives. Schema-valued `unevaluatedProperties`, `unevaluatedItems`, `contentSchema`, a write-only root, or inspection errors leave values unavailable,
without raw fallback. `{}` means an empty object. No defaults or credential contents are added. Changes require startup configuration
and restart. Descriptors retain schemas, without validators or mutation actions.
Agent discovery uses
`GET /namespaces/{namespaceId}/agents/{agentId}/driver-configurations`; the exact
Agent and contribution owner's read permissions determine the returned sections.
Owner bindings supply same-origin actions and availability. Actions always
reauthorize; discovery is not an authorization capability.

## Package identity and factory exports

The reviewed package is a direct dependency of
`apps/controller/package.json`, recorded at the same exact version in
`pnpm-lock.yaml`. For example:

```json
{
  "dependencies": {
    "@acme/enterprise-configuration-driver": "1.2.3"
  }
}
```

The package must be a direct production dependency pinned to its exact installed version.
Version ranges, tags, Git references, transitive dependencies, workspace-only
packages, and development dependencies are unsupported. Installation and image
builds disable npm lifecycle scripts, so packages must contain precompiled
JavaScript.

A standard npm package manifest provides identity and an ESM entry point. One
leading UTF-8 byte order mark is accepted, as it is by Node:

```json
{
  "name": "@acme/enterprise-configuration-driver",
  "version": "1.2.3",
  "type": "module",
  "exports": { ".": "./dist/index.js" }
}
```

The root export is resolved as Node's `import()` resolves it: ordered target
arrays and the `node`, `import`, `module-sync`, `node-addons`, and `default`
conditions in key order, with `"."` only at the top level. Invalid targets and
unmatched conditions permit another array entry. The selected target must name
an existing file exactly (no extension, directory, or `main` lookup). Its query
and fragment remain part of the imported module URL, as in Node. A selected
missing file, directory, or failed import stops startup. The entry must be
`.mjs`, or `.js` whose nearest `package.json` within the package declares
`"type": "module"`; Node's import uses that file, not always the package root.
The refusal names that `package.json`. Node can also load a `.js` file outside a
module scope when it detects ESM syntax; the controller refuses it on purpose.
For every entry the controller accepts, Node fixes the format from package
metadata alone, before any package code runs; neither the file's contents nor
Node's `--no-experimental-detect-module` flag changes it. Accepting detected
ESM would tie startup to Node's detection heuristic, which has changed between
releases, and the only way to read a detected format without running the file
is Node's process-lifetime module hooks. Node treats the shape as a
mistake: outside `node_modules` it warns about such a file and asks for
`"type": "module"`. To fix a refusal, add `"type": "module"` to the
`package.json` it names, or rename the entry to `.mjs`.

The entry point exports the existing Driver contract, not a separate plugin
manifest or public plugin SDK. The controller validates its closed JSON Schema
with TypeBox, then applies the Driver's own semantic validation:

```js
export const configurationSchema = {
  type: "object",
  additionalProperties: false,
  required: ["endpoint"],
  properties: { endpoint: { type: "string" } },
};

export function validateConfiguration(configuration) {
  // Shape is already checked. Return only semantic errors, never submitted values.
  return configuration.endpoint.startsWith("https://")
    ? []
    : [{ path: "/endpoint", code: "INVALID_VALUE", message: "Use an HTTPS endpoint." }];
}

export function createDriver({
  id,
  implementation,
  configuration,
  platformState,
  getOperationAbortSignal,
}) {
  // IAM receives platform state; Compute receives the current-operation getter.
}
```

Only IAM factories receive `platformState`, the controller-owned state object.
The bundled IAM Driver calls `platformState.loadNativeIAMState()` for each
identity lookup and authorization decision; installed Drivers must do the same.
The runtime cannot enforce installed package internals, so operators must
review that behavior. Tenants and operator YAML cannot supply platform state.

Only Compute factories receive `getOperationAbortSignal`, a controller-owned
function returning the current reconciliation operation's `AbortSignal`, or
`undefined` outside an operation. Drivers can use it to stop in-flight provider
work when an operation loses its lease or is cancelled. Tenants and operator
YAML cannot supply or replace the function.

Every Compute Driver must implement `ensureNamespace`, `deleteNamespace`,
`prepareRevision`, `stopRevision`, and `retireRevision`. Production also requires
`activateRevision` and `deactivateRevision`; development permits their absence.
See the [ComputeDriver contract](compute.md) for staged activation and preflight.
Startup checks structure, not workload isolation.

Provide any defaults explicitly in Installation YAML or document them in the
Driver package. OCC does not merge package-provided defaults.

## Select the installed Driver

IAM, Compute, Configuration, and Sandbox selections accept only `id`, optional
`package`, and `configuration`. Omit `package` for a bundled Driver. The
Secret selection accepts only the bundled Kubernetes implementation. The optional
Repo selection accepts only the bundled GitHub implementation with its declared
Backend member. Secret and Repo do not accept installed packages. Installed implementation identity is
`<package-name>@<installed-version>`; bundled identity is intrinsic. Operators
cannot supply `implementation` or `version`; factory identity and capability
must match the selection:

```yaml
drivers:
  configuration:
    id: acme-configuration
    package: "@acme/enterprise-configuration-driver"
    configuration:
      endpoint: "https://config.acme.example"
  iam:
    id: acme-iam
    package: "@acme/enterprise-iam-driver"
    configuration: {}
  compute:
    id: acme-compute
    package: "@acme/enterprise-compute-driver"
    configuration:
      endpoint: "https://compute.acme.example"
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: inCluster
```

Include the required `occ` settings and use the
[complete production Installation example](../../guides/deploy/production-installation.md#configure-the-installation)
as the baseline for the selected Drivers. Each Driver owns its closed
configuration schema; bundled Kubernetes settings apply only when that bundled
Driver is selected. Startup YAML can select Secret storage but must not contain
Agent Secret values. Registry credentials, persisted IAM policy, and unsupported
settings do not belong in Installation YAML.

Set `NODE_ENV=production` or `NODE_ENV=development` explicitly and set
`OCC_CONFIG_PATH` to the absolute path of the complete operator-owned YAML. The
selected package interface is the same in both modes; production adds Compute
staged-activation requirements.

## Private package credentials

Private-registry credentials belong in an operator-owned npmrc outside the
checkout, readable only by its owner. Local dependency installation can select
it through `NPM_CONFIG_USERCONFIG`; image builds accept it as the ephemeral
BuildKit secret `id=npmrc`, not as a build argument or copied source file.

The controller image mounts npmrc only for `pnpm install --frozen-lockfile --prod --ignore-scripts`.
`.dockerignore` excludes npmrc files. Keep registry tokens out of source, image
layers, lockfiles, Helm values, startup YAML, logs, and runtime Pods.

For image builds that also need to download pnpm from a mirror, follow the
[registry mirror procedure](../../guides/deploy/production-installation.md#build-through-a-package-registry-mirror).

## Loading, updates, and startup failures

Publish the reviewed immutable controller image and configure the same digest
for the API and worker. Both processes load only explicitly selected packages
at startup from the same operator-owned Installation configuration. Restart
both after configuration changes; packages are never installed or hot-reloaded
inside running Pods.

Update or remove a package by reviewing the direct dependency and lockfile,
rebuilding the image, and updating Driver selection together. To recover,
restore the previous image and its matching Installation configuration.

Startup fails on unavailable or indirect packages, mismatched metadata, invalid
exports or configuration, incorrect capability/identity, and missing production
Compute methods. These checks do not prove that installed IAM honors policy or
that installed Compute isolates workloads; operator review remains mandatory.

## Related

- [Drivers overview](../../guides/integrations/drivers.md)
- [Compute comparison](compute-matrix.md)
- [Packaged-driver testing](../../testing/local.md#packaged-driver-integration)

The [Driver package loader](../../../apps/controller/src/composition/driver-packages.ts)
resolves installed packages and checks their factories;
[Installation composition](../../../apps/controller/src/composition/installation-config.ts)
validates selections and constructs the runtime bundle.

Namespace setup follows the [registration lifecycle](namespace-lifecycle.md).
