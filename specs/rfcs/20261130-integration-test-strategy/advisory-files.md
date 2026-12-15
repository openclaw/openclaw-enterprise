---
rfc: index.md
---

# Find the QA Advisory test by name

[Topic map](advisory.md) · [Additional checks](advisory-checks.md) · [Decision](index.md)

Use the keys to find the exact source for each [scenario](advisory.md).
The links use [main at d5575b5ef](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882).
An arrow links an entry file to the function that registers or runs its case.
The [runner](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/run-tests.ts#L327-L343) selects a whole file unless the caller supplies a test name.
The [reporter](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/runner-reporter-output.ts#L588-L632) checks expected titles. Other tests in the file can also run.

## k3d

[dev-up-k3d](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/dev-up-k3d.json) has four files and eight required titles.
The Keycloak file also registers [two diagnostic checks](advisory-checks.md#keycloak).

| Key | Entry and source line | Exact expected title |
| --- | --- | --- |
| K1 | [dev-up-k3d-refusals-real.test.ts:3](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-refusals-real.test.ts#L3) → [dev-up-installation-workflows.ts:77](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/dev-up-installation-workflows.ts#L77) | dev-up refuses mismatched image selections before creating a cluster |
| K2 | [dev-up-k3d-refusals-real.test.ts:3](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-refusals-real.test.ts#L3) → [dev-up-installation-workflows.ts:138](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/dev-up-installation-workflows.ts#L138) | dev-up refuses gateway trust when Kubernetes does not enforce NetworkPolicy |
| K3 | [dev-up-k3d-real.test.mjs:37](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-real.test.mjs#L37) | dev-up installs the selected Kubernetes control plane and cleans up its owned cluster |
| K4 | [dev-up-k3d-real.test.mjs:443](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-real.test.mjs#L443) | dev-up prepares the real Codex sandbox with a Compose control plane |
| K5 | [dev-up-k3d-keycloak-real.test.ts:16](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-keycloak-real.test.ts#L16) → [dev-up-installation-workflows.ts:341](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/dev-up-installation-workflows.ts#L341) | dev-up Keycloak profile signs in the administrator, preserves the realm and cleans up |
| K6 | [dev-up-k3d-keycloak-real.test.ts:16](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-keycloak-real.test.ts#L16) → [dev-up-installation-workflows.ts:689](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/dev-up-installation-workflows.ts#L689) | dev-up Keycloak second-pass failure retains recovery state until owned cleanup succeeds |
| K9 | [dev-up-k3d-standalone-real.test.ts:389](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-standalone-real.test.ts#L389) | standalone occ dev lifecycle runs outside a checkout with packaged artifacts and cleans up |
| K10 | [dev-up-k3d-standalone-real.test.ts:904](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-standalone-real.test.ts#L904) | standalone occ dev cleans up owned state and cluster when OCI chart pull fails |

## Podman

[dev-up-podman](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/dev-up-podman.json) has one file and four required titles.
P1 through P3 use the same loop. P4 checks the private proxy. The other
[Podman job](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L298-L319) runs M4.

| Key | Entry and source line | Exact expected title |
| --- | --- | --- |
| P1 | [dev-up-podman-real.test.ts:30](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-podman-real.test.ts#L30) | Podman dev-up bounds failed initialization and removes only its owned resources |
| P2 | [dev-up-podman-real.test.ts:30](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-podman-real.test.ts#L30) | Podman dev-up bounds blocked initialization and removes only its owned resources |
| P3 | [dev-up-podman-real.test.ts:30](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-podman-real.test.ts#L30) | Podman dev-up bounds cancelled build and removes only its owned resources |
| P4 | [dev-up-podman-real.test.ts:278](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-podman-real.test.ts#L278) | Podman QA reaches private Envoy from fixture-pinned addresses after theme and Preset preparation |

## Gateway routing

The [job named `oidc-agent-chat`](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L381-L406) runs the entire
[gateway-routing lane](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/gateway-routing.json) by default. It has four files and five required titles.

| Key | Entry and source line | Exact expected title |
| --- | --- | --- |
| G1 | [agent-network-proxy-kubernetes-real.test.ts:17](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/agent-network-proxy-kubernetes-real.test.ts#L17) | an Agent without channels saves and deploys a proxy selection without granting channel egress |
| G2 | [harness-topology-k3d-routing-real.test.mjs:21](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/harness-topology-k3d-routing-real.test.mjs#L21) | production dedicated Codex consumes Envoy-routed workspace files through OCC |
| G3 | [native-admin-k3d-real.test.ts:11](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/native-admin-k3d-real.test.ts#L11) → [native-admin-browser.mjs:1566](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1566) | production native admin UI opens through OCC and preserves Agent boundaries |
| G4 | [native-admin-k3d-real.test.ts:17](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/native-admin-k3d-real.test.ts#L17) → [native-admin-browser.mjs:1842](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1842) | two people share an embedded native Gateway with selective stream withdrawal |
| G5 | [oidc-agent-chat-k3d-real.test.ts:6](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/oidc-agent-chat-k3d-real.test.ts#L6) → [native-admin-browser.mjs:1898](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1898) | OIDC owner creates an Agent and a shared operator chats without administrative access |

## OpenShell

[openshell](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/openshell.json) has nine files and twelve required file and title pairs.
O4 and O5 each run through **both** first-Agent entries. The first uses Compose
with Control UI. The second uses Kubernetes. O5 is a required child of O4.
Eight files [omit browser preparation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/openshell.json#L30-L156).
The wrappers share the [same supporting checks](advisory-checks.md#first-agent).

| Key | Entry and source line | Exact expected title |
| --- | --- | --- |
| O1 | [openshell-withdrawal-real.test.ts:12](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/openshell-withdrawal-real.test.ts#L12) → [openshell-sandbox-workflows.mjs:5544](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5544) | OpenShell credential withdrawal revokes live model access |
| O2 | [openshell-optional-plugin-withdrawal-real.test.ts:6](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/openshell-optional-plugin-withdrawal-real.test.ts#L6) | OpenShell optional Slack withdrawal preserves model, Google, independent policy, and Source custody |
| O3 | [openshell-upstream-real.test.ts:14](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/openshell-upstream-real.test.ts#L14) → [openshell-sandbox-workflows.mjs:5544](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5544) | OpenShell model and tool upstream outages fail closed |
| O4 | [local-first-agent-openshell-real.test.mjs:7](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-openshell-real.test.mjs#L7) and [local-first-agent-openshell-k3d-real.test.mjs:6](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-openshell-k3d-real.test.mjs#L6) → [local-first-agent-real.test.mjs:670](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L670) | a local Kubernetes installer can deploy and reuse an Agent but cannot replace its key after external changes |
| O5 | [local-first-agent-openshell-real.test.mjs:7](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-openshell-real.test.mjs#L7) and [local-first-agent-openshell-k3d-real.test.mjs:6](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-openshell-k3d-real.test.mjs#L6) → [local-first-agent-real.test.mjs:1445](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1445) | staged native OpenClaw redeployment resumes the same session with retained files and required-worker execution |
| O6 | [dev-up-openshell-k3d-real.test.mjs:298](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-openshell-k3d-real.test.mjs#L298) | dev-up installs the pinned OpenShell profile in its owned k3d cluster |
| O7 | [dev-up-openshell-k3d-real.test.mjs:1021](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-openshell-k3d-real.test.mjs#L1021) | dev-up runs OCC in Compose with OpenShell and Kubernetes Compute in k3d |
| O8 | [openshell-gateway-tool-policy-real.test.ts:13](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/openshell-gateway-tool-policy-real.test.ts#L13) → [openshell-sandbox-workflows.mjs:4572](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L4572) | OpenShell dedicated Agents enforce Gateway tool policy during normal work |
| O9 | [sandbox-driver-openshell-scratch-k3d-real.test.ts:3](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts#L3) → [openshell-sandbox-workflows.mjs:5544](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5544) | Managed OpenShell refuses operator scratch PVCs before Agent deployment |
| O10 | [namespace-driver-openshell-k3d-real.test.ts:102](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L102) | bootstrap reconciles managed OpenShell Workspaces before any Agent, then runs Agents in both Namespaces |

## Matrix

[qa-matrix](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/qa-matrix.json) has one file and one required title,
[shipped installations: canonical QA matrix](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L332).
The workflow selects six IDs from [this entry](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs).
A full selection has **ten** selector and environment pairs. A focused PR
can also run M4 on Kubernetes.

| Key | Current selector | Full selection | Feature stages in the report |
| --- | --- | --- | --- |
| M1 | [http-chat](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L711-L718) | Compose and Kubernetes, each with Codex and OpenClaw | `human and service HTTP turns and isolated conversations` |
| M2 | [agent-audit](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L720-L725) | Compose with Codex | `authorized Agent reads and linked deployment audit records` |
| M3 | [console-secrets](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L728-L738) | Compose and Kubernetes with Codex | `Console Credential Source lifecycle, Configuration references and Namespace deletion blockers` |
| M4 | [model-ui](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L743-L860) | Podman Compose with OpenShell and OpenClaw | `real model nonce, unauthenticated denial and exact identity` then `dedicated configured-provider Source and real model turn` or `embedded configured-provider Source and real model turn`, then `trusted native UI and live WebSocket model response` |
| M5 | [gateway-startup-credentials](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L867-L873) | Kubernetes with Codex | `Source authorization, native Gateway delivery and revision cleanup` |
| M6 | [vault-gateway-startup-credentials](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L866-L873) | Kubernetes with Codex, separate Vault installation | `Source authorization, native Gateway delivery and revision cleanup` |

The [runner](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-report.mjs#L28-L40) also registers
[setup stages](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L573-L708) for startup, the default Namespace, both
plugin catalogs and preset checks. Only M3 and M4 need
[Console login](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-selection.mjs#L470). Keep each Agent's deployment,
authentication and [cleanup](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-installation.mjs#L734-L764) with its selector.
The report groups the cases by installation and preset. These stages and
groups do not add scenarios.

### Preserve shared setup

The [workflow](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L113-L122)
runs M1, M2 and M3 together on Compose with Codex. M1, M3 and M5 share
a Kubernetes installation with Codex. M6 requires its own [Secret Driver](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-selection.mjs#L95-L102).
M1 on OpenClaw has two installations. M4 owns its Podman installation.
Keep six installations for this selection and compare [actual cleanup counts](merge.md#stage-2-exit-criteria).

## Which files run together

- The [six-hour schedule](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L3-L17), a main dispatch with blank input or `all`,
  and an eligible `full-qa` PR select all five lanes. This gives 21 test jobs plus selection.
  Nine OpenShell files and four k3d files each get a job. Add one routing job,
  five [Docker matrix jobs](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L110-L122) and two Podman jobs.
- An [opted-in main push](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L42-L57) omits K1 through K10. Preserve the existing PR
  environment and same-repository checks. The workflow excludes Dependabot PRs.
  The advisory result does not replace required checks.
- [Focused labels](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L123-L136) add their selections unless `full-qa` applies.
  `qa-openshell-compose` and `qa-openshell-k3d` pick their respective O4/O5
  entry and its children. `qa-keycloak-installation` picks K5 through K8.
  `qa-openclaw-model-ui` picks M4 on Kubernetes with OpenClaw.
- [Exact-file dispatch](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L144-L185) accepts 18 paths on main. It omits both
  Podman jobs. Selecting the matrix file keeps all five Docker jobs.
  Selecting one routing file limits the native job to that file.
  **G1 can pass while the job fails.** G1 produces no browser media.
  The [upload step](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L407-L417)
  allows missing media after a successful focused run only for G2.
  Require browser media for G3 through G5 when separating these jobs.
