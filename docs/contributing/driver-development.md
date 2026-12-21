# Develop a Driver

Use this guide to add an implementation of an existing OpenClaw Control Plane
(OCC) Driver contract. The Installation selects Drivers; an individual Agent or
tenant cannot install or switch them. Start with the contract for the capability
you are changing.

## 1. Choose the contract

The shared TypeScript contracts define the methods and data each Driver exchanges
with OCC. The [base Driver types](../../packages/contracts/src/drivers/index.ts) are
separate from each capability's `drivers/<capability>/index.ts`. Each reference links its
interface file, explains who calls those methods, what each implementation must
enforce, and which failures must stop the operation:

- [Compute](../reference/drivers/compute.md), [Configuration](../reference/drivers/configuration.md), and [IAM](../reference/drivers/iam.md)
- [Sandbox](../reference/drivers/sandbox.md), [Credential Proxy](../reference/drivers/credential-proxy.md), and [Secret](../reference/drivers/secret.md)
- [Plugin](../reference/drivers/plugin.md) and [ServiceAccount](../reference/drivers/service-account.md)

Installed npm packages can implement **Compute, Configuration, IAM, or Sandbox**.
The Installation selects Sandbox and Credential Proxy separately. The bundled
OpenShell Drivers can share a registration. See
[develop a Credential Proxy Driver](credential-proxy-driver.md). Secret, Plugin,
and ServiceAccount have bundled selections only. To change one of those
capabilities, update its bundled implementation.

Use the [supported selections](../reference/drivers/selection.md#supported-selections)
and [repository layout](../layout.md#source-ownership) to find the capability owner. Bundled
infrastructure implementations live under `apps/controller/src/drivers/`; native
IAM lives in `packages/iam/`. Composition lives in `apps/controller/src/composition/`.

### Keep one contract per capability

For a shared operation, each Driver must provide the same guarantees given
equivalent inputs, permissions and resource state. Where the contract lets
inputs vary, use the selected Driver's declarations. For example, each
[Channel Driver](../reference/drivers/channel.md#method-directory-context-schema)
declares which fields a directory lookup accepts in `context`.

- **Reuse the caller's interface.** Define shared operations, fields, settings,
  CLI flags and Console actions once. Switching Drivers must not require a
  different way to request the same behavior. Keep backend connection and
  operating settings in the Driver.
- **Define defaults once.** Share the schema and validation for common
  fields. Specify units, limits, precedence and how to handle omitted,
  empty and null values. Apply defaults in the operation that owns them.
- **Ask for each decision once.** Derive access from the resource that
  authorizes it. Preserve independent approvals even when they allow the
  same action. Never require a second setting to repeat an approval.
- **Share the decision logic.** Reuse the owning operation's logic for
  preview, save, execution, live updates and recovery where supported.
  Pass the result and its restrictions to the Driver. The Driver translates
  and enforces them without reconstructing the decision.
- **Preserve lifecycle guarantees.** Keep the contract's version checks,
  error reporting, redaction, audit, retry, revocation and cleanup behavior.
  Report what was saved and what took effect separately. Before retrying
  saved work, recheck any permissions that can change.
- **Declare limits.** Use the optional features the Driver declares
  through its contract. Keep provider names out of shared decisions.
  A Driver that cannot meet a required guarantee must not advertise the
  capability. Reject an unsupported operation as soon as you know the limit
  applies to it. A deployment limit alone does not justify rejecting a valid
  draft. Never ignore a field, widen access or silently switch backends.

### Use the contracts in a separate Driver project

From the OpenClaw Enterprise repository root, with dependencies installed via
`pnpm install --frozen-lockfile`, pack both packages from the same revision.
Set `archives` to the absolute path of the `vendor` directory in your Driver
project.

```sh
archives=/absolute/path/to/driver-project/vendor
mkdir -p "$archives"
pnpm --dir packages/utils pack --out "$archives/utils.tgz"
pnpm --dir packages/contracts pack --out "$archives/contracts.tgz"
```

In the Driver project's root `pnpm-workspace.yaml`, add this entry to the
top-level `overrides` mapping. The path is relative to the workspace root.

```yaml
overrides:
  "@openclaw-enterprise/utils": "file:./vendor/utils.tgz"
```

From that same root, run `pnpm add ./vendor/contracts.tgz`. The override resolves
the contracts package's dependency on `@openclaw-enterprise/utils` to the local
archive. Your TypeScript code can then import from `@openclaw-enterprise/contracts`.

## 2. Implement and register it

For an installed implementation, export a closed `configurationSchema`,
`validateConfiguration`, and `createDriver` from a precompiled JavaScript ESM
entry point. The platform validates structure before calling the semantic validator,
which returns a readonly field-error list (empty on success), as described in
[configuration definitions](../reference/drivers/selection.md#configuration-definitions-and-discovery);
factories consume the original validated input. Callbacks receive an isolated,
frozen copy and cannot replace configuration values. Declare runtime contributions only when a
resource-owner binding supplies their authorization and lifecycle. A Sandbox
advertising `networkPolicy` must contribute `(agent, sandbox-network-policy)`.
Return one Driver with the selected `id` and `implementation`, the expected
`capability`, and its required methods. The controller must declare the package
as a direct production dependency at an exact version. Update the lockfile with
it. Consult the [package and factory contract](../reference/drivers/selection.md#package-identity-and-factory-exports)
for the complete loader rules.

For a bundled implementation, follow the existing capability directory and wire
it into controller composition.

OCC owns platform authorization and resources. An execution Driver must
stay within the scope it receives. Check backend ownership before changing
a resource and make retries safe where the contract requires it. An
installed package runs with control-plane authority, so review its publisher
and code. Startup validation checks the shape of the configuration. It
cannot establish that the code protects tenant boundaries.

## 3. Verify and document the change

Run the following from the repository root with dependencies installed:

```sh
pnpm typecheck
pnpm test:files -- tests/integration/driver-plugin-installation.test.ts
```

The second command exercises package installation and controller admission for
fixture Drivers. It does not verify your backend. Extend the relevant
[conformance and integration coverage](../testing/README.md) and exercise your
implementation through its normal API or worker caller, with the real backend
needed to prove the behavior. Cover consequential failures such as an unavailable
backend, access outside the admitted scope, or cancellation where supported.

### Compare implementations

Run the same cases against each implementation of the shared feature.
Use the same shared inputs and supply any fields each Driver requires.
Record the first implementation's requests and expected results with
the contract so the next Driver can reuse them.

1. Set a shared field to its default, then omit it. Try empty, null and invalid
   values. For each input, compare the effective values, saved state and
   field errors across implementations.
2. Exercise an allowed request and a denied request. Check the actual
   effect on the backend and the status the caller sees. For an unsupported
   option, verify that the refusal identifies the limit and preserves
   existing state.
3. Where applicable, interrupt the operation, retry it and confirm cleanup.
   If two approvals allow the same action, revoke one and verify that
   recovery honors only the remaining approval's scope.

Report results and verification gaps for each backend. Document any limit,
what triggers it and how the caller can respond. When behavior changes,
update the capability reference or implementation guide and the owning
[runtime flow](runtime-flows.md). Use the contributor
[documentation guide](documentation.md) for placement and writing conventions.
