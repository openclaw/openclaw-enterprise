---
rfc: index.md
---

# Account for checks outside the expected titles

[Topic map](advisory.md) · [Entry files](advisory-files.md) · [Decision](index.md)

At [d5575b5ef](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882), the hosted files register
**six additional top-level cases** and **18 additional child test sites**, two opt-in.
The counts use source locations. They exclude repeated configurations and the
matrix's generated stage names. A child can run more than once or depend on an
earlier result. A parent pass cannot substitute for a required child.

## Keycloak

K7 and K8 run with [K5 and K6](advisory-files.md#k3d). They check how CI
reports failed setup. K8 generates [six failures](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-keycloak-real.test.ts#L58-L101)
as fixture data. The test must keep launcher content out of the report.

| Key | Source | Exact title or template | Proposed owner |
| --- | --- | --- | --- |
| K7 | [dev-up-k3d-keycloak-real.test.ts:18](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-keycloak-real.test.ts#L18) | Keycloak mismatch reports the expected checkpoint and ignores error accessors | `tooling/select-tests` |
| K8 | [dev-up-k3d-keycloak-real.test.ts:52](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-keycloak-real.test.ts#L52) | Keycloak mismatch keeps launcher content out of CI results and full diagnostics | `tooling/select-tests` |

## First Agent

Both [O4/O5 entries](advisory-files.md#openshell) register F1 through F13.
F1, F2, F3 and F10 are top-level cases. [The shared file](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L446-L449)
registers F3, which owns F4 through F9. F10 owns F11 through F13.
These checks support selection and diagnostics. They cannot prove that an
operator can read logs from a live Agent.

| Key | Source | Exact title or template | Proposed owner |
| --- | --- | --- | --- |
| F1 | [local-first-agent-real.test.mjs:375](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L375) | the first-Agent command advertises its default and preserves explicit or recorded model selections | `agent/first-start` |
| F2 | [local-first-agent-real.test.mjs:394](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L394) | the first-Agent model check discovers the gateway in the tenant namespace | `agent/first-start` |
| F3 | [local-first-agent-native-failure-cases.ts:176](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L176) | native terminal failures report only fixed failure codes | `agent/diagnose` |
| F4 | [local-first-agent-native-failure-cases.ts:263](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L263) | name the held failure and its provider response | `agent/diagnose` |
| F5 | [local-first-agent-native-failure-cases.ts:393](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L393) | print other for values outside the fixed vocabularies | `agent/diagnose` |
| F6 | [local-first-agent-native-failure-cases.ts:459](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L459) | read no provider response without a held model-check failure | `agent/diagnose` |
| F7 | [local-first-agent-native-failure-cases.ts:487](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L487) | bind every read to the exact revision | `agent/diagnose` |
| F8 | [local-first-agent-native-failure-cases.ts:584](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L584) | pass work that has not failed | `agent/diagnose` |
| F9 | [local-first-agent-native-failure-cases.ts:594](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-native-failure-cases.ts#L594) | name a failed redeploy's code and model check without peer text | `agent/diagnose` |
| F10 | [local-first-agent-real.test.mjs:448](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L448) | the missed native handoff deadline reports only Pod readiness and fixed runtime output for its exact revision | `agent/diagnose` |
| F11 | [local-first-agent-real.test.mjs:523](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L523) | count known events without publishing values retained by the log API | `agent/diagnose` |
| F12 | [local-first-agent-real.test.mjs:557](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L557) | request no log pages without exactly one ready Pod per role | `agent/diagnose` |
| F13 | [local-first-agent-real.test.mjs:587](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L587) | keep workspace-node pending and exclude a log page with the wrong source | `agent/diagnose` |

## Native worker

[O5](advisory-files.md#openshell) registers these children when a
[fresh Kubernetes installation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L706-L711) provides an
[audit reader](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L875-L884).
A1 and A2 use `first` and `replacement` for `${stage}`.
A2 needs the preceding turn result. This gives up to six child instances at
four sites. [Without the reader](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1246-L1264), the test runs the initial
workspace and execution check inline. Do not infer audit coverage from it.

| Key | Source | Exact title or template | Proposed owner |
| --- | --- | --- | --- |
| A1 | [local-first-agent-real.test.mjs:986](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L986) | dedicated OpenClaw links the saved message to the turn on the `${stage}` revision | `observability/trace-audit` |
| A2 | [local-first-agent-real.test.mjs:1011](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1011) | dedicated OpenClaw answers chat and records its model response on the `${stage}` revision | `observability/trace-audit` |
| A3 | [local-first-agent-real.test.mjs:1250](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1250) | the first native worker reads its workspace and runs exec | `agent/recover` |
| A4 | [local-first-agent-real.test.mjs:1254](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1254) | dedicated OpenClaw links HTTP turns in the same session to their saved messages | `observability/trace-audit` |

## Optional plugin

[O2](advisory-files.md#openshell) registers T1 to T3 in hosted QA. A Credential
Source reaches the selected MCP server. The excluded tool stays unavailable.
T3 runs the imported Skill separately. T4 and T5 require [optional inputs](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/openshell.json#L70-L74)
that Advisory does not supply. T4 needs the Slack MCP token file, channel ID
and Vault configuration. T5 needs Vault. The separate M6 job supplies neither
input to this file. A successful Slack read cannot prove message delivery.

| Key | Source | Exact title or template | Proposed owner |
| --- | --- | --- | --- |
| T1 | [openshell-optional-plugin-withdrawal.ts:810](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-optional-plugin-withdrawal.ts#L810) | Native MCP call reaches the imported server with its selected credential | `drivers/plugin/use-tool` |
| T2 | [openshell-optional-plugin-withdrawal.ts:906](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-optional-plugin-withdrawal.ts#L906) | MCP policy forwards the selected tool and blocks the excluded tool | `drivers/plugin/use-tool` |
| T3 | [openshell-optional-plugin-withdrawal.ts:992](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-optional-plugin-withdrawal.ts#L992) | The mixed package mounts and runs the imported skill | `agent/install-skill` |
| T4 | [openshell-optional-plugin-withdrawal.ts:668](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-optional-plugin-withdrawal.ts#L668) | Vault-backed Slack MCP read succeeds in a native OpenClaw turn | `drivers/plugin/use-tool` |
| T5 | [openshell-optional-plugin-withdrawal.ts:910](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-optional-plugin-withdrawal.ts#L910) | Vault replacement survives failed Proxy delivery and reaches the controlled origin on retry | `drivers/sandbox/openshell/rotate-credential` |

## Repeat the inventory review

1. At the linked commit, open the [workflow](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L82-L163).
   For each [lane](advisory-files.md), count unique `files[].path` values and
   pairs of path and `expectedTests[]` value. Include both O4/O5 entries.
   The totals must be 19 paths, 30 pairs and 28 distinct title strings.
2. Expand the matrix title into [M1 through M6](advisory-files.md#matrix).
   Compare the workflow selections with [all 22 selectors](routing.md#qa-advisory-first).
   Keep a single copy of each case invoked by another selector.
3. Follow each entry's imports and registration calls. Match the six top-level
   cases above. Check the nine F children, four A sites and five T sites.
   Exclude configuration, teardown hooks and generated report stages.
   The [four other workspace children](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/harness-topology-k3d-real.mjs#L6306-L6645)
   require a [different caller](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/harness-topology-k3d-real.test.mjs#L298).
4. Compare each key with the [topic map](advisory.md). For mixed tests, check
   that each result appears once. Verify each path against the
   [catalog](capabilities.md#proposed-scenario-catalog). List any missing match separately.
