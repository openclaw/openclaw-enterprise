---
rfc: index.md
---

# QA Advisory tests by topic and scenario

[Decision](index.md) · [Scenario catalog](capabilities.md#proposed-scenario-catalog) · [Exact titles and triggers](advisory-files.md) · [Additional checks](advisory-checks.md)

The [hosted workflow](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml) at
`d5575b5efeec7568d6e58985eb1410d4711bd882` contributes tests to **28 of 52**
proposed QA Matrix scenarios. No current
Advisory case completes an [End2End use case](end2end.md).

[Five lanes](advisory-files.md) select **19 files** with **30 required file and
title pairs**. Two first-Agent titles each have two entries. Replace the matrix
container with its six hosted selectors. This leaves **27 distinct case titles
and six selectors**. The files also register [six other cases and 18 child test sites](advisory-checks.md).
Two child sites need optional inputs. Counts describe source coverage only.

Each key links to the current test. **17 titles or selectors need a split.**
For example, M3 checks a Source and a Namespace. The rows with the same
key assign different assertions. Keep each assertion in one scenario.
Keep setup, cleanup and retries with the caller. **Support only** means the
scenario still needs a caller that proves its result. A shared step cannot
give two scenarios a pass.

## Agent

| Scenario | Current tests and proposed split |
| --- | --- |
| `agent/chat` | [M1](advisory-files.md#matrix) `http-chat` covers [human and service turns, recall, private history and interruption](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-http-chat.ts#L532-L882). Include [M4](advisory-files.md#matrix) `model-ui` [browser reply](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L853-L860), [G3](advisory-files.md#gateway-routing) [native turn](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1692-L1699) and [G5](advisory-files.md#gateway-routing) [stop and resume](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L2336-L2351). [O6](advisory-files.md#openshell) [reopens the same conversation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-owner-session.mjs#L179-L215). |
| `agent/deploy` | [O10](advisory-files.md#openshell) [deploy in both Namespaces](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L728-L775), verify real turns and [remove both Agents](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L808-L898). [K3](advisory-files.md#k3d) [deploys Codex and probes its sandbox](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-real.test.mjs#L228-L371) with a controlled response. [K9](advisory-files.md#k3d) [deploys the packaged Preset and checks workspace confinement](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-standalone-real.test.ts#L667-L876). |
| `agent/diagnose` | [F3–F9](advisory-checks.md#first-agent) terminal failures and [F10–F13](advisory-checks.md#first-agent) missed handoff. **Support only.** Check safe output and correct log selection. Operator log access still needs live proof. |
| `agent/edit-workspace` | [G2](advisory-files.md#gateway-routing) [write and read four files](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/harness-topology-k3d-routing-real.test.mjs#L32-L45) through OpenClaw Control Plane (OCC). Verify model use. [G3](advisory-files.md#gateway-routing) [retain an edit](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1790-L1793) through stop and redeployment. Add a denied write. |
| `agent/first-start` | [O4](advisory-files.md#openshell) install, reuse the Agent and refuse a changed key. [O6](advisory-files.md#openshell) [repeat setup without changing the deployment](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-owner-password-session.ts#L285-L369). [F1–F2](advisory-checks.md#first-agent) check model selection and Gateway discovery. Keep both control planes. |
| `agent/install-skill` | [T3](advisory-checks.md#optional-plugin) runs an imported Skill. **Support only.** Add a failed update and retry. |
| `agent/recover` | [O5](advisory-files.md#openshell) replace the worker after setup expires. Retain files and the session. [A3](advisory-checks.md#native-worker) checks execution on the initial worker. [G3](advisory-files.md#gateway-routing) [restore the open chat](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1739-L1781) and [G5](advisory-files.md#gateway-routing) [retain both profiles](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L2363-L2389) after Gateway replacement. |
| `agent/switch-model` | [M4](advisory-files.md#matrix) `model-ui` [reconfigures the provider](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L749-L851) and checks the next turn. **Support only.** [Dedicated mode keeps the model and Source. Embedded mode changes a name.](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L39-L73) Prove which upstream answered. |

## Automation

| Scenario | Current tests and proposed split |
| --- | --- |
| `automation/manage-schedule` | [O8](advisory-files.md#openshell) [create, update and run a schedule](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L4862-L5073). Check the transcript, history, foreign job denial and command restrictions. This tests the Agent tool. [G5](advisory-files.md#gateway-routing) [creates a paused job, reads it through the native UI, denies a peer and deletes the job](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L2258-L2317). Add stale-edit proof. |

## Drivers

| Scenario | Current tests and proposed split |
| --- | --- |
| `drivers/sandbox/openshell/enforce-policy` | [O1](advisory-files.md#openshell) [embedded refusal and native policy](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5775-L5787). [O3](advisory-files.md#openshell) [reject untrusted or unavailable upstreams](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5746-L5761). [O4](advisory-files.md#openshell) check [`python-web` when configured](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1533-L1593). [O8](advisory-files.md#openshell) enforce Gateway tool restrictions after redeployment. |
| `drivers/sandbox/openshell/git-access` | [O3](advisory-files.md#openshell) [Git relay](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5590-L5593). **Support only.** Add Reader and Contributor checks on an authorized private repository. |
| `drivers/sandbox/openshell/isolate-workspace` | [O10](advisory-files.md#openshell) `namespace-lifecycle` checks [tenant grants and Workspace identity](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L776-L807). **Support only.** Add a check that a peer cannot read another Agent's files. |
| `drivers/sandbox/openshell/provision` | [O9](advisory-files.md#openshell) `scratch-volume` refuses an operator claim, then accepts managed storage. [O10](advisory-files.md#openshell) [prepare Workspaces before Agents](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L600-L682). [O7](advisory-files.md#openshell) [add a second Workspace](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-openshell-k3d-real.test.mjs#L1390-L1429). [O3](advisory-files.md#openshell) [retry without duplication](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L5739-L5745). [O5](advisory-files.md#openshell) [release Sandbox and storage](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1401-L1435). |
| `drivers/sandbox/openshell/rotate-credential` | [O1](advisory-files.md#openshell) checks [Provider updates and withdrawal](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L2602-L2750). **Support only.** It restores the original key before the live turn. [Vault peer isolation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-sandbox-workflows.mjs#L2632-L2808) and [T5](advisory-checks.md#optional-plugin) delivery recovery are opt-in. Prove that a different valid key works before withdrawal. |
| `drivers/sandbox/openshell/withdraw-plugin` | [O2](advisory-files.md#openshell) `openshell-optional-plugin-withdrawal` removes [Slack and imported credentials](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-optional-plugin-withdrawal.ts#L1003-L1124). Other routes remain usable. Add removal of the plugin itself. |
| `drivers/compute/reconnect` | [G2](advisory-files.md#gateway-routing) [rotate keys and certificates, replace the Gateway Pod and restore routed reads](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/harness-topology-k3d-routing-real.test.mjs#L46-L117). Its public GitHub read checks connectivity only. |
| `drivers/configuration/apply` | [G3](advisory-files.md#gateway-routing) [edit native configuration](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1677-L1685), restore management and [refuse another edit](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1808-L1835). |
| `drivers/iam/grant-access` | [G3](advisory-files.md#gateway-routing) [dedicated sharing and delegation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1594-L1601), [G4](advisory-files.md#gateway-routing) embedded sharing and [G5](advisory-files.md#gateway-routing) `oidc-agent-chat` [withdrawal and regrant](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L2390-L2468). [O6](advisory-files.md#openshell) [revoke a collaborator while the owner stays connected](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-owner-password-session.ts#L461-L607). [G1](advisory-files.md#gateway-routing) [require a separate Source grant](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/agent-network-proxy-kubernetes-real.test.ts#L151-L195). [O10](advisory-files.md#openshell) [deny creation and revoke queued access](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L903-L1006). |
| `drivers/plugin/use-tool` | [T1–T2](advisory-checks.md#optional-plugin) use the selected MCP credential and block the excluded tool. [Catalog discovery](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-installation.mjs#L704-L730) supports setup. The MCP receiver and Google exchange use fixtures. [T4](advisory-checks.md#optional-plugin) adds a live Slack read only with explicit inputs. Add removal proof. |

## Credentials, identity and installation

| Scenario | Current tests and proposed split |
| --- | --- |
| `credentials/manage-source` | [M3](advisory-files.md#matrix) `console-secrets` [block deletion, unbind and delete](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-browser.mjs#L201-L288). [O6](advisory-files.md#openshell) [create and retire an unbound Source](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-openshell-k3d-real.test.mjs#L939-L990) through the CLI. |
| `credentials/start-gateway` | [M5–M6](advisory-files.md#matrix) use [the same checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L140-L270) on separate stores. Denial preserves the existing copy. A redeploy replaces the Gateway value. The dedicated Harness cannot read it. Stop removes both copies. |
| `identity/sign-in` | [K5](advisory-files.md#k3d) sign in again after Keycloak restart. [K9](advisory-files.md#k3d) [checks Console sign-in and the session cookie](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-standalone-real.test.ts#L570-L645). [G5](advisory-files.md#gateway-routing) [enroll and return through OIDC](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L2062-L2205). [O6](advisory-files.md#openshell) [renew and end the owner's session](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-owner-session.mjs#L216-L242) across tabs with a test issuer. |
| `installation/initialize` | [K1](advisory-files.md#k3d) image mismatch, [K3](advisory-files.md#k3d) [Kubernetes install and operator access](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-k3d-real.test.mjs#L91-L192), [K4](advisory-files.md#k3d) Compose preparation without a model turn, [K6](advisory-files.md#k3d) failed second Helm pass and recovery. [K9–K10](advisory-files.md#k3d) run outside a checkout with locally packaged artifacts and recover from a failed chart pull. [O6](advisory-files.md#openshell) and [O7](advisory-files.md#openshell) install OpenShell on k3d with Kubernetes and Compose control planes. [P1–P3](advisory-files.md#podman) roll back failed, blocked or cancelled Podman setup. [P4](advisory-files.md#podman) checks private Envoy reachability. Its TLS 404 cannot prove a model turn. |
| `installation/remove-namespace` | [M3](advisory-files.md#matrix) `console-secrets` [show the blocking Agent](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-browser.mjs#L289-L324). [O10](advisory-files.md#openshell) [remove owned Namespaces and preserve external resources](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/namespace-driver-openshell-k3d-real.test.ts#L1008-L1187). Join refusal and successful retry on the same Namespace. |

## Network, observability and tooling

| Scenario | Current tests and proposed split |
| --- | --- |
| `network/change-routing` | [G2](advisory-files.md#gateway-routing) [stops one preview and preserves its peer](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/harness-topology-k3d-routing-real.test.mjs#L118-L189). The stopped route returns 404. Its peer still returns 200. |
| `network/enforce-egress` | [K2](advisory-files.md#k3d) refuse a cluster without policy enforcement. [K5](advisory-files.md#k3d) [verify HTTPS from the API Pod to Keycloak and a separate listener](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/dev-up-keycloak.mjs#L170-L305). [G1](advisory-files.md#gateway-routing) save, deploy and clear a proxy without channel traffic. Reject invalid settings and an unavailable proxy fleet. [O6](advisory-files.md#openshell) [restrict callbacks by Namespace](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/dev-up-openshell-k3d-real.test.mjs#L684-L756). |
| `observability/trace-audit` | [M2](advisory-files.md#matrix) `agent-audit` [deny reads, then link authorized reads and deployment](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L281-L329). [G3](advisory-files.md#gateway-routing) [attribute native actions](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/native-admin-browser.mjs#L1789). [A1–A2](advisory-checks.md#native-worker) and [A4](advisory-checks.md#native-worker) link saved messages, HTTP turns and replies to their revisions. |
| `tooling/select-tests` | [K7–K8](advisory-checks.md#keycloak) verify checkpoint reporting and redaction. **Support only.** They cannot show that selection detects a missing test. |

## What does not fit

- **Conditional checks.** [T4 and T5](advisory-checks.md#optional-plugin) have owners but no hosted inputs.
  Keep them separate from the default selection. Do not infer a pass from O2.
- **Shared setup.** [Installation, preset and cleanup stages](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L576-L708)
  support the selected caller. Keep startup checks under `installation/initialize`.
  Reuse setup across scenarios. Do not count fixtures, browser media or stages as tests.
- **Available elsewhere.** The [selection table](routing.md#qa-advisory-first)
  separates six hosted selectors, four aliases and twelve unselected IDs.
  Preserve existing access controls. This inventory does not request a CI change.

## Scenarios without a hosted Advisory test

These **24** paths can have tests in other workflows. For example, withdrawing
a Slack credential cannot prove delivery. The installer cases do not complete
the quickstart. See the [other lanes](routing.md#other-test-lanes) for those sources.

| Topic | Scenarios with no independent Advisory case |
| --- | --- |
| `agent` | `configure-search`, `manage-preset`, `override-harness`, `search-memory` |
| `drivers/sandbox/strands-box` | `isolate-workspace`, `replace-listener`, `serve-model` |
| `drivers/channel` | `change-proxy`, `deliver` |
| `drivers/compute` | `manage-host` |
| `drivers/credential-proxy` | `authorize` |
| `drivers/plugin` | `approve-action` |
| `drivers/repo` | `git-access`, `revoke-reader`, `write` |
| `drivers/secret` | `rotate` |
| `drivers/service-account` | `connect` |
| `drivers/token-service` | `renew` |
| `identity` | `connect-database` |
| `installation` | `upgrade` |
| `observability` | `dashboard`, `trace-turn` |
| `delivery` | `start-images`, `verify-artifact` |
