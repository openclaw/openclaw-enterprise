---
status: Proposed
implementation_status: Not implemented
author: sjug
---

# Proposal: Include read-only `/sys/fs/cgroup` in the default OpenShell filesystem policy

- **ID:** RFC-20261207-openshell-cgroup-read-only-default
- **Created:** 2026-12-07
- **Last updated:** 2026-12-09
- **RFC PR:** [#8419](https://github.com/openclaw/openclaw-enterprise/pull/8419)
- **Related:** [#8239](https://github.com/openclaw/openclaw-enterprise/issues/8239), [#8238](https://github.com/openclaw/openclaw-enterprise/pull/8238), [OpenShell Sandbox Driver](../../docs/reference/drivers/openshell-sandbox.md), [Managed OpenShell workload flow](../../docs/flows/openshell-managed-workload.md), [OpenShell Sandbox provisioning](../../docs/flows/openshell-sandbox-provisioning.md)

<a id="problem-and-decision"></a>

## Summary

Append read-only `/sys/fs/cgroup` to `OPENSHELL_DEFAULT_READ_ONLY_PATHS` when `policy.filesystem` is omitted (`9` -> `10` default paths; `10` -> `11` effective `read_only` entries in `ManagedOpenShellSandbox` with `/opt/oce/runtime/openshell-bootstrap.cjs`), so cgroup-aware runtimes in new managed Sandboxes read container CPU and memory limits instead of host CPU counts.

Because changing the default breaks redeployment for existing prior 9-path Sandboxes, this RFC proposes an exception to `AGENTS.md`'s no-compatibility-shims rule scoped strictly to omitted `policy.filesystem` where stored policy differs only by `/sys/fs/cgroup`: `ManagedOpenShellSandbox` preserves that creation default on existing retained Sandboxes, and refuses all other incompatible retained Sandboxes before any candidate Agent-owned runtime Provider, policy, workload, or start write.

## Motivation

When `drivers.sandbox.configuration.policy.filesystem` is omitted, `OpenShellSandboxDriver` renders nine default read-only paths (`/bin`, `/usr`, `/lib`, `/proc`, `/dev/urandom`, `/etc`, `/var/log`, `/app`, `/opt/devtools`) under OpenShell's `hard_requirement` Landlock ruleset ([`driver.ts`](../../apps/controller/src/drivers/sandbox/openshell/driver.ts)). Neither OCE's default nor OpenShell v0.1.11's default grants `/sys/fs/cgroup`.

In Kubernetes containers with a CFS CPU limit on multi-core nodes, CPU affinity spans all host logical CPUs while cgroup v2 enforces `cpu.max`. Because Landlock denies `/sys/fs/cgroup` with `EACCES`, Rust's `std::thread::available_parallelism()` falls back to host affinity. In [#8239](https://github.com/openclaw/openclaw-enterprise/issues/8239), a Dedicated Codex Sandbox (`4 CPU` / `4 GiB` limit on a 112-vCPU node) started `113` `tokio-rt-worker` threads and held `1,316.7 MiB` idle memory. With read-only `/sys/fs/cgroup`, it started `4` workers and held `651.6 MiB` (`50.5%` / `665.0 MiB` reduction). Go 1.25+ and the JVM also read `/sys/fs/cgroup`, though only Rust/Tokio was measured in [#8239](https://github.com/openclaw/openclaw-enterprise/issues/8239).

Changing the default affects existing retained Sandboxes because of OpenShell's managed lifecycle:

- **Frozen creation policy:** `ManagedOpenShellSandbox` retains one Sandbox per Agent ID ([`managed.ts`](../../apps/controller/src/drivers/sandbox/openshell/managed.ts)). Although OpenShell v0.1.11's `UpdateConfig` allows additive filesystem paths that take effect on restart, `UpdateSandbox` keeps creation-time `sandbox.spec.policy` frozen. OCE's `reconcilePolicy()` requires the non-network fields (`fixedPolicy()`) of live `current.policy` to match `sandbox.spec.policy`, and Credential Proxy ([`credential-proxy/openshell/driver.ts`](../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts)) derives expected Repository-route policies from `sandbox.spec.policy`.
- **Current failure mode:** During redeployment, [`worker.ts`](../../apps/controller/src/worker.ts) calls `compute.stopRevision()` to stop the serving predecessor first, and `reconcilePolicy()` throws an untyped error (`Managed replacement cannot change static policy or middleware bindings.`). The worker retries it as `DEPENDENCY_UNAVAILABLE` until its attempt budget expires and fails the candidate permanently, leaving the predecessor stopped. Failing incompatible `staticPolicy` changes with `SandboxRevisionUnsupportedError("SANDBOX_WORKLOAD_IMMUTABLE", ...)` surfaces an immediate, actionable status instead of exhausting retries.

<a id="scope"></a>

## Goals

1. Newly created managed Sandboxes on Installations omitting `policy.filesystem` receive read-only `/sys/fs/cgroup` (never writable `/sys/fs/cgroup` or broader `/sys`).
2. Existing managed Agents created under the prior 9-path default keep redeploying without stranding workloads or desynchronizing Credential Proxy.
3. Incompatible retained Sandboxes fail before any candidate Agent-owned runtime Provider, policy, workload, or start write — using `SANDBOX_WORKLOAD_IMMUTABLE` for incompatible `staticPolicy` and retaining existing errors for non-static `fixedPolicy` mismatches or missing policy observation.
4. Explicit `policy.filesystem` objects (including `{}` and partial lists) replace defaults verbatim, and docs state reach, mount prerequisites, pre-upgrade opt-out syntax, and file-preserving replacement order.

## Non-goals

- In-place live filesystem mutation on activated retained Sandboxes (requires lifting OCE's frozen-`spec.policy` invariants separately).
- Changing how staged Repository-route Credential Proxy derives base network defaults from creation-time `sandbox.spec.policy`.
- Changing Installations that already configure an explicit `policy.filesystem` (including the quickstart template) in this change; see Reach and Unresolved questions.
- Per-runtime thread/heap env vars, cgroup v1 qualification, or granting `/sys` or writable `/sys/fs/cgroup`.

<a id="design"></a>

## Proposal

### 1. Default filesystem policy and reach

`OpenShellSandboxDriver` owns `OPENSHELL_DEFAULT_READ_ONLY_PATHS` in [`driver.ts`](../../apps/controller/src/drivers/sandbox/openshell/driver.ts). Appending `/sys/fs/cgroup` expands the omitted-`policy.filesystem` default from 9 to 10 paths. Explicit `policy.filesystem` objects still replace both default lists verbatim (`readOnly` defaults to `[]` when omitted inside an explicit object). `OpenShellSandboxDriver` keeps `/tmp` writable, and `ManagedOpenShellSandbox` strips `/sandbox/...` subpaths before appending read-write `/sandbox` and `/opt/oce/managed` plus read-only `/opt/oce/runtime/openshell-bootstrap.cjs` (companion PR [#8238](https://github.com/openclaw/openclaw-enterprise/pull/8238) updates [`openshell-sandbox.md`](../../docs/reference/drivers/openshell-sandbox.md) to document this).

**Reach:** Because explicit `policy.filesystem` replaces defaults verbatim, Installations built from configurations that set `policy.filesystem` explicitly — including [`docs/snippets/openshell-quickstart/kubernetes/installation.jq`](../../docs/snippets/openshell-quickstart/kubernetes/installation.jq) (used by the Kubernetes and EKS setup guides) and the reference example in [`openshell-sandbox.md`](../../docs/reference/drivers/openshell-sandbox.md) (`filesystem: { readWrite: ["/sandbox"] }`) — do **not** automatically inherit `/sys/fs/cgroup`. To opt in on such an Installation, operators either add `/sys/fs/cgroup` to an explicit `policy.filesystem.readOnly` list or omit `policy.filesystem` to adopt the 10-path default. Either change alters static policy for existing retained Sandboxes, so operators must migrate those Agents via the file-preserving replacement order in Section 2.

### 2. Managed replacement, prior-default exception, and pre-Provider validation

In `ManagedOpenShellSandbox` ([`managed.ts`](../../apps/controller/src/drivers/sandbox/openshell/managed.ts)), covering both `provisionHarness()` and `provisionStagedHarness()`, this RFC introduces a `staticPolicy()` projection (`filesystem`, `landlock`, `process`) alongside existing `fixedPolicy()` (all policy fields except `network_policies`, including `version` and `network_middlewares`):

- **New Sandbox (`existing === undefined`):** Created with the 10-path default (`+ /sys/fs/cgroup`, 11 entries with bootstrap) and matching `openclaw.dev/managed-policy-baseline-v1` (`POLICY_BASELINE`).
- **Existing Sandbox matching current defaults or explicit policy:** Reconciles normally.
- **Prior-default preservation exception (omitted `policy.filesystem` only):** `AGENTS.md` (_Production and compatibility boundary_) forbids backward-compatibility shims and requires failing explicitly on unsupported state. Unlike the retired `driver_config` layout (`SANDBOX_RECREATION_REQUIRED` in [lifecycle and retained files](../../docs/reference/drivers/kubernetes-openshell-compute.md#lifecycle-and-retained-files)), existing prior 9-path Sandboxes remain healthy under their creation policy. When `policy.filesystem` is omitted and `staticPolicy(existing.spec?.policy)` matches `staticPolicy(desired.spec.policy)` with only `/sys/fs/cgroup` removed from `filesystem.read_only`, `ManagedOpenShellSandbox` preserves that creation `filesystem.read_only` list across `POLICY_BASELINE`, provider/policy reconciliation, `updateSandbox()`, and readback.
- **Network-policy reconciliation:** `reconcilePolicy()` still compares `fixedPolicy()` against `existing.spec.policy` and live `current.policy`. Non-Repository Sandboxes keep reconciling authorized base `network_policies` changes while stopped and recomputing `POLICY_BASELINE`. Staged Repository-route delivery continues reading creation-time `sandbox.spec.policy`.
- **End state and removal condition:** Preserving prior 9-path Sandboxes defers migration rather than eliminating it, and OCE exposes no API listing which Agents still use the old default. Removing the exception while prior 9-path Sandboxes remain triggers predecessor-stopped `SANDBOX_WORKLOAD_IMMUTABLE` failures on redeploy. Remove it only after either: (a) an operator migration/retirement window followed by auditing OpenShell Gateway `GetSandbox` `spec.policy.filesystem.read_only` confirms no prior 9-path Sandboxes remain, or (b) OCE lifts `reconcilePolicy()`'s frozen-`spec.policy` invariant and Credential Proxy's creation-time `spec.policy` dependency so stopped Sandboxes adopt `/sys/fs/cgroup` in place via OpenShell's additive `UpdateConfig`.
- **File-preserving replacement order:** Managed storage is bound to the Agent ID; deleting an Agent permanently removes it ([lifecycle and retained files](../../docs/reference/drivers/kubernetes-openshell-compute.md#lifecycle-and-retained-files)). To migrate a prior 9-path Agent to `/sys/fs/cgroup` or move a 10-path Agent to an explicit opt-out:
  1. Copy retained files while the original Agent is running. If already stopped under an incompatible policy, restore its creation `policy.filesystem` and redeploy first. For a 10-path Agent stopped under a post-upgrade 9-path opt-out, restore its creation policy by temporarily omitting `policy.filesystem` (do not set an explicit 10-path list, which would disable the prior-default exception for prior 9-path Agents); because `policy.filesystem` is Installation-wide, any new Sandbox created during that window receives `/sys/fs/cgroup` until the opt-out is re-applied.
  2. Create a replacement Agent under the desired policy, restore files, and verify it serves normally.
  3. Delete the original Agent only after verification succeeds.
- **Pre-Provider-write validation and refusal scope:** Before candidate provisioning runs, `worker.ts` calls `compute.stopRevision()` (invoking Kubernetes Compute's internal `shutdownRevisionRuntime()`) to stop any serving predecessor. For staged revisions, Credential Proxy's `removeDeployment` prunes live `network_policies` and detaches credential Providers while leaving `sandbox.spec.policy` and the Agent-owned runtime Provider intact. Within provisioning, idempotent Namespace-shared `ensureRuntimeProfile()` runs first. Before any candidate Agent-owned runtime Provider write (`createProvider`, `updateProviderCredentials`, `updateProviderConfig`) across missing-Provider creation, same-revision setup renewal, and cross-revision replacement, `ensureRuntimeProvider()` requires `client.getPolicyStatus` and checks stored `sandbox.spec?.policy` and live `current.policy` against effective `fixedPolicy()`. `reconcileHarness()` and `reconcilePolicy()` enforce the same checks:
  - Incompatible stored or live `staticPolicy` (`filesystem`, `landlock`, `process`, including explicit `policy.filesystem`) fails immediately with `SandboxRevisionUnsupportedError("SANDBOX_WORKLOAD_IMMUTABLE", ...)` and zero candidate Agent-owned Provider, policy, workload, or start writes.
  - Non-static `fixedPolicy` mismatches (`version`, `network_middlewares`) and missing `client.getPolicyStatus` also fail before any candidate Agent-owned Provider write with their existing untyped error.
  - In every refusal, the retained runtime Provider stays intact so restoring creation policy and redeploying re-attaches credentials and resumes cleanly (qualified live under `AC-4`).

### 3. Trust boundary and workload-scoped cgroup opt-out

Landlock grants read access to every file exposed under `/sys/fs/cgroup`; the container runtime and mount configuration control what that mount exposes. Per the [Linux cgroup v2 namespace specification](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html#interaction-with-other-namespaces) and [`cgroup_namespaces(7)`](https://man7.org/linux/man-pages/man7/cgroup_namespaces.7.html), `/proc/self/cgroup` reading `0::/` proves only cgroup namespace root membership, not that `/sys/fs/cgroup` excludes host or sibling hierarchies.

The default grant is supported only when all three prerequisites hold:

1. cgroup v2 with private container cgroup namespaces (`/proc/self/cgroup` reads `0::/`).
2. A **workload-scoped cgroup v2 mount** at `/sys/fs/cgroup`: `/proc/self/mountinfo` reports mount root `/` with type `cgroup2` at `/sys/fs/cgroup`, and `/sys/fs/cgroup/cgroup.procs` contains the container PID (`$$`). As a conservative check against nested or sibling sub-cgroups, `/sys/fs/cgroup` should also contain zero child directories.
3. Restricted Pod Security Admission on the OpenShell-managed Harness namespace and tenant namespaces.

Operators must evaluate these prerequisites **before upgrading**:

- **Pre-upgrade verification:** Because a pre-upgrade default Sandbox denies `/sys/fs/cgroup` under Landlock, verify mount scope either in a **disposable Installation's OpenShell Sandbox** (same node pool, RuntimeClass, and OpenShell-managed Harness namespace config, with explicit `policy.filesystem` adding `/sys/fs/cgroup`) or by inspecting Sandbox Pod container-runtime mount config outside Landlock. Do **not** set an explicit `policy.filesystem` on a live pre-upgrade Installation that differs from retained Sandboxes' creation policy: `policy.filesystem` is Installation-wide, explicit overrides are never preserved under the prior-default exception, and any redeploy during that window stops its predecessor and fails.
- **Pre-upgrade opt-out:** If any prerequisite fails, configure the exact prior 9-path `policy.filesystem` before upgrading: `readOnly: ["/bin", "/usr", "/lib", "/proc", "/dev/urandom", "/etc", "/var/log", "/app", "/opt/devtools"]` and `readWrite: ["/tmp", "/dev/null"]` in that exact order. `filesystemPolicy()` renders this identically to the prior omitted default, so existing prior 9-path Sandboxes keep reconciling while new Sandboxes omit `/sys/fs/cgroup`.
- **Post-upgrade opt-out irreversibility:** After upgrade, new Sandboxes on Installations omitting `policy.filesystem` receive `/sys/fs/cgroup`. Because OpenShell v0.1.11 rejects removing filesystem paths on a live Sandbox and `policy.filesystem` is Installation-wide, applying the 9-path opt-out _after_ 10-path Sandboxes exist leaves them exposed until replaced and fails their next redeploy with `SANDBOX_WORKLOAD_IMMUTABLE` until migrated via Section 2's replacement order.

### Architecture

Dashed arrows and dashed boxes mark proposed behavior; green boxes mark unchanged implemented stages.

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
  Cfg["<b>Installation config</b><br/>policy.filesystem omitted"]
  Fs["<b>filesystemPolicy()</b><br/>10-path default (+ /sys/fs/cgroup)"]
  SvcCheck{"<b>ManagedOpenShellSandbox</b><br/>Retained Sandbox exists?"}
  SvcNew["<b>Create Sandbox</b><br/>10-path default (+ /sys/fs/cgroup)"]
  PreProv{"<b>Before Provider writes</b><br/>getPolicyStatus + stored &amp; live fixedPolicy valid?"}
  SvcGF{"<b>Exact prior 9-path default?</b><br/>Omitted override, no other drift"}
  SvcNormal["<b>Reconcile normally</b><br/>Update Provider, policy, workload, start"]
  SvcKeep["<b>Preserve creation static policy</b><br/>Reconcile network/baseline, start"]
  SvcRefuse["<b>Refuse before Provider writes</b><br/>SANDBOX_WORKLOAD_IMMUTABLE / fixedPolicy error"]
  Cfg -.-> Fs
  Fs -.-> SvcCheck
  SvcCheck -.->|No| SvcNew
  SvcCheck -.->|Yes| PreProv
  PreProv -.->|Matches 10-path| SvcNormal
  PreProv -.->|Static differs| SvcGF
  PreProv -.->|Non-static or no observer| SvcRefuse
  SvcGF -.->|Yes, live matches| SvcKeep
  SvcGF -.->|No or live drift| SvcRefuse
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef impl fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Cfg actor
  class SvcCheck,PreProv,SvcGF gate
  class SvcNormal impl
  class Fs,SvcNew,SvcKeep,SvcRefuse pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

## Interface changes

### APIs

No new operations or error codes. The status message for `SANDBOX_WORKLOAD_IMMUTABLE` in [`packages/occ/src/deployment-work-status.ts`](../../packages/occ/src/deployment-work-status.ts) will also name `Sandbox policy`.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

- **OpenShell Sandbox Driver configuration ([`driver.ts`](../../apps/controller/src/drivers/sandbox/openshell/driver.ts)):** Omitted `policy.filesystem` adds `/sys/fs/cgroup` to `filesystem.read_only`; schema and explicit replacement semantics do not change.
- **Managed replacement ([`managed.ts`](../../apps/controller/src/drivers/sandbox/openshell/managed.ts)):** Enforces the pre-Provider `getPolicyStatus` / `fixedPolicy()` / `staticPolicy()` validation and prior 9-path preservation contract in Section 2.
- **`SandboxDriver` interface:** No changes.

## Simplifications

Refusing all prior 9-path Sandboxes with `SANDBOX_WORKLOAD_IMMUTABLE` avoids the exception, but stops and fails existing Agents on next redeploy until recreated or pinned to 9 paths globally. Keeping 9 paths leaves new Agents on Installations omitting `policy.filesystem` over-allocating host CPU threads unless operators maintain explicit overrides. No infrastructure simplifications.

## Acceptance Criteria

- **AC-1 (Goal 1, 4):** Managed OpenShell emits `/sys/fs/cgroup` in `read_only` (never `read_write`, `/`, `/sys`, `/sys/fs`) when `policy.filesystem` is omitted, and preserves explicit `{}`, empty, partial, and explicit-cgroup policies verbatim (7-case matrix in `tests/integration/sandbox-driver-startup.test.ts`).
- **AC-2 (Goal 1):** On a multi-core cluster (`limits.cpu` below node vCPU, cgroup v2, `cgroupns=private`, workload-scoped mount, omitted `policy.filesystem`), a new Dedicated Codex Sandbox gets `/sys/fs/cgroup` in `read_only`, reads `cpu.max`/`memory.max`, denies cgroup writes and `/sys/kernel`, sizes Tokio workers to the CPU limit, and serves `200 OK` chat through a real Gateway.
- **AC-3 (Goal 2):** A stopped prior 9-path Sandbox redeploys cleanly with omitted `policy.filesystem`: unchanged `network_policies` keeps `spec.policy`, live policy, and `POLICY_BASELINE` at the prior default with retained files and Credential Proxy rotation intact (qualified live against a real Gateway and in fixtures); non-Repository Sandboxes with authorized `network_policies` changes while stopped update `network_policies`, recompute `POLICY_BASELINE`, and keep `observeNetworkPolicy()` / `applyNetworkPolicy()` working (verified in `tests/integration/sandbox-driver-startup.test.ts` fixtures).
- **AC-4 (Goal 3, 4):** On a stopped retained Sandbox, incompatible stored or live `staticPolicy` fails with `SANDBOX_WORKLOAD_IMMUTABLE`, and non-static `fixedPolicy` mismatches (`network_middlewares`, `version`) or missing `client.getPolicyStatus` fail with their existing error — all with zero candidate Agent-owned Provider (`createProvider`, `updateProviderCredentials`, `updateProviderConfig`), policy, workload, or start writes. Verify all refusal branches and intact retained Provider in `tests/integration/sandbox-driver-startup.test.ts`, and qualify refused-redeploy -> restore-creation-policy -> redeploy recovery (predecessor stop, `removeDeployment`, credential re-attachment) live against a real Gateway.
- **AC-5 (Goal 1, 4):** In disposable k3d clusters (cgroup v2, omitted `policy.filesystem`), `tests/helpers/openshell-template-resources.mjs` verifies `/sys/fs/cgroup` in `read_only`, `0::/` in `/proc/self/cgroup`, a workload-scoped `cgroup2` mount (`/proc/self/mountinfo` root `/` with `cgroup2`, PID in `cgroup.procs`, zero child directories), period-independent `cpu.max` ratio (`cpu_quota * 1000 === cpuMillicores * cpu_period`), `memory.max`, and denied cgroup writes.

## Delivery and verification

1. Review this RFC and link it from Draft PR [#8238](https://github.com/openclaw/openclaw-enterprise/pull/8238).
2. Implement the default, prior-default exception, pre-Provider validation, `SANDBOX_WORKLOAD_IMMUTABLE` refusal, policy matrix, k3d probe, and docs in [#8238](https://github.com/openclaw/openclaw-enterprise/pull/8238).
3. Verification status: `AC-1`, `AC-3` (fixtures), and `AC-4` (fixtures) pass on Draft [#8238](https://github.com/openclaw/openclaw-enterprise/pull/8238); `AC-2` and `AC-3` (live retained replacement and Credential Proxy) ran on an earlier `#8238` commit; `AC-4` (live refusal + recovery against a real Gateway) and `AC-5` (live disposable k3d probe) remain unverified pending maintainer decision on this RFC.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

1. **Strict `SANDBOX_WORKLOAD_IMMUTABLE` refusal for all prior 9-path Sandboxes:** Follows `AGENTS.md` and `SANDBOX_WORKLOAD_IMMUTABLE` with uniform policy per Installation, but stops and fails existing Agents on next redeploy until recreated or pinned to 9 paths globally.
2. **In-place additive `UpdateConfig` on stopped Sandboxes:** OpenShell v0.1.11 already accepts additive filesystem paths via `UpdateConfig` taking effect on restart; only OCE's `reconcilePolicy()` (`fixedPolicy` == `spec.policy`) and Credential Proxy's creation-time `spec.policy` derivation block it. Lifting both invariants avoids any shim and solves migration permanently, but widens the change across Credential Proxy and policy reconciliation; kept separate unless maintainers prefer it over the temporary exception.
3. **Per-runtime env vars or explicit-only config:** Misses subprocesses/memory limits or forces every operator to maintain the full path list manually.

## Unresolved questions

- **Prior-default exception vs. strict refusal vs. lifting frozen-`spec.policy` (deciding owner: OCE maintainers):** Approve the temporary prior 9-path preservation exception (acknowledging it defers migration and requires inventory verification or lifting frozen-`spec.policy` before removal), require strict `SANDBOX_WORKLOAD_IMMUTABLE` refusal on next redeploy, or lift OCE's frozen-`spec.policy` invariants so stopped Sandboxes upgrade in place.
- **Quickstart template and reference examples (deciding owner: OCE maintainers):** Keep `docs/snippets/openshell-quickstart/kubernetes/installation.jq` and `openshell-sandbox.md` on explicit `filesystem: { readWrite: ["/sandbox"] }` for now, or update them in a follow-up (requiring replacement migration for existing quickstart Sandboxes).
- **Visibility enforcement (deciding owner: OCE security review):** Confirm documented cgroup v2 / private cgroup namespace / workload-scoped mount prerequisites plus `AC-5` suffice without a per-launch Sandbox probe.

## References

- Issue [#8239](https://github.com/openclaw/openclaw-enterprise/issues/8239), Draft PR [#8238](https://github.com/openclaw/openclaw-enterprise/pull/8238), RFC PR [#8419](https://github.com/openclaw/openclaw-enterprise/pull/8419)
- [Linux cgroup v2 namespace interaction](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html#interaction-with-other-namespaces), [`cgroup_namespaces(7)`](https://man7.org/linux/man-pages/man7/cgroup_namespaces.7.html)
- [OpenShell Sandbox Driver](../../docs/reference/drivers/openshell-sandbox.md), [Kubernetes OpenShell Compute](../../docs/reference/drivers/kubernetes-openshell-compute.md)
- [Provisioning flow](../../docs/flows/openshell-sandbox-provisioning.md), [managed workload flow](../../docs/flows/openshell-managed-workload.md)
