---
rfc: index.md
---

# Bootstrap and use the first Agent

[Decision](index.md) · [Migration plan](../../plans/20261130-integration-test-strategy/index.md) · [Other prepared cases](routing.md)

Select the four new paths only for an approved release, an explicit regression
check or a manual request. Keep existing [`full-integ` cases](merge.md#selection-tags)
on their current schedule and protected callers. No End2End case is mandatory
on merge. Keep the same steps when the environment
changes. An environment supplies a target and compatible services. It cannot
replace a user action under test.

## Bootstrap

| Path | Starting point and action | Evidence and teardown |
| --- | --- | --- |
| `bootstrap/k3d` | On a clean runner, follow [local setup](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/guides/deploy/local-setup.md) with pinned images, a private kubeconfig and a new k3d cluster that enforces NetworkPolicy. | Sign in as the first operator, call the installed API and open the Console. Delete the owned cluster, registry and state. Verify the default context did not change. |
| `bootstrap/k8s` | Use an explicitly selected disposable Kubernetes target provisioned outside k3d. Follow [the production installation guide](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/guides/deploy/production-installation.md) with Helm, the required database roles, migrations and bootstrap credentials. | Verify the installed controller, operator access and tenant permissions. Show allowed and denied traffic. Remove only the installation and resources this run created. Preserve the host cluster. |

The second path interprets “k8” as a prepared Kubernetes cluster. Both paths
start without an OCE Installation. An existing healthy target cannot prove
bootstrap. A first-Agent run may reuse an installation helper, but only a
bootstrap run verifies and reports the installation procedure.

## First Agent

Use a fresh Namespace and one Agent per journey. Use separate test accounts
and approved service fixtures. Record the installation, Agent, deployed version
and conversation IDs. Supply credentials through the existing protected inputs.
Before setup, verify that the Codex account permits the required [permission
profile](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-selection.mjs#L214-L227) and has an authorized
Linear connection. Block the journey if Git, Slack or Linear cannot run.

| Path | What the user must do |
| --- | --- |
| `first-agent/api` | Use supported authenticated OCC HTTP operations to create the Agent, configure Slack, grant GitHub access, add the plugin, save and deploy. Check the resulting resources and actual deployment after each change. |
| `first-agent/console` | In the browser, create the Agent, edit [Slack settings](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/guides/console/channels-and-credentials.md), assign [repository access](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/guides/repository-credentials.md), [add the plugin](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/guides/console/configuration-plugins-and-files.md), save and deploy. Reopen the saved views. Capture redacted UI evidence. |

Both routes must prove the following on that same Agent. Keep all configuration
actions on the selected surface. A helper may prepare service accounts and
observe results. If a required control is absent, report the gap.

1. Onboard the Agent with a real model. Save a unique preference and retain
   the original chat. Verify that the deployed Agent replies.
2. Connect an approved [Slack Socket Mode app](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/guides/integrations/slack.md).
   Send a marked mention from a separate user or sender bot. Confirm one reply
   from the intended Agent in that thread. Reserve the app for one consumer.
3. Grant read access to a test GitHub repository. Ask the Agent to read a
   run-specific value absent from the prompt. Compare it with an independent
   observer's copy. Confirm that a second private repository remains inaccessible.
   This proves a GitHub read. Keep branch writes and API mutations in their own
   [feature tests](capabilities.md).
4. Add a plugin and deploy. Start with [Linear](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/openshell-linear-read.mjs#L232-L357).
   Require an actual tool call and match its response to a known team ID.
   Neither a catalog listing nor a model's claim proves service access.
5. From Slack, request the approved fixture value and the plugin result.
   Match both in the reply and the corresponding provider evidence. Reopen the
   original chat and verify recall after redeployment. Use synthetic public
   test values in messages. Never post credentials or private repository data.

On any exit, remove owned bindings, revoke temporary grants, delete the Agent,
verify deletion and release the app. Register cleanup as resources are created.
Keep redacted service IDs and failure evidence. Check for an existing effect
before repeating an interrupted write. Cleanup failure fails the run.

## Swap an environment

Select the installation target, execution mode, Harness, Sandbox and required
service Drivers separately from the path. Require an explicit list of valid
combinations for each journey. Check [Harness topology](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/reference/harness-execution.md#supported-topology),
the [Driver selections](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/reference/drivers/selection.md#supported-selections),
the installed capabilities from `GET /installation` and available grants.
Check static incompatibilities before allocating anything. Check the installed
target before creating an Agent. Reject a mismatch without falling back.

| Harness and mode | Sandbox | What can be selected |
| --- | --- | --- |
| OpenClaw, embedded | None | A basic turn on a supported target. The full Slack journey needs dedicated execution. |
| Codex, dedicated | None | Plain Kubernetes is possible. Verify repository and plugin support before admitting a journey. |
| Codex, dedicated | OpenShell | First candidate for both journeys with approved Slack, GitHub and Linear fixtures. The combined path still needs qualification. |
| OpenClaw, dedicated | OpenShell | Experimental. Require advertised support and containment. The journey needs separate Slack qualification and a compatible native plugin. |
| Codex, dedicated | Strands Box | Exclude all current profiles from the combined journey. [Stock managed mode](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/reference/drivers/strands-box.md#stock-launcher-preview) permits scoped Git but excludes plugins. Stock key mode also excludes Git. |

The [default Strands receiver](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/reference/drivers/strands-box.md#default-container-receiver)
exposes the model credential to tools. Its development procedure requires a
synthetic key, a controlled endpoint and no repository credentials. Keep it out
of live service runs. Reject any request for the combined journey on this target.

Reject embedded Codex, any embedded Sandbox and unsupported Strands Box
combinations. The [current setup helper](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-installation.mjs#L71-L106)
needs separate Strands Box preparation. To verify a swap, run the same
first-Agent steps on k3d and a prepared Kubernetes target with dedicated
Codex and OpenShell. Keep the assertions unchanged. For a common model turn,
compare embedded OpenClaw with dedicated Codex on plain Kubernetes, then
compare OpenShell with eligible stock Strands Box on dedicated Codex.
Qualify the complete journey again for every additional profile.
[GitHub Actions downloads](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/sandbox-github-actions.md)
require **both** prepared Agents for comparison. A single-driver run cannot pass
that paired case. Never count an excluded combination as a passing result.

## What can move now

**Local k3d quickstart fits End2End.** Its setup is easy to reuse for
`bootstrap/k3d`. The [current quickstart](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/ci/k3d-quickstart.md)
onboards in the Control UI, configures Linear by script and checks recall.
Its old Git stage was retired. The two first-Agent journeys need new Slack and
GitHub evidence. The Console route also needs actual UI configuration and
deployment. Preserve protected manual execution and the existing
reviewed-commit restriction on the development branch. Neither tag applies
to this quickstart.

**The observability demo fits QA Matrix.** Its [two entry files](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites/k3d-observability-demo.json)
can share `observability/dashboard` with little restructuring. Keep the chart
and guide checks as supporting evidence. Require installed fixture ingestion,
Grafana queries, a browser filter and dashboard images from the same target.
The [demo](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/ci/observability-demo.md#scenarios) does not
prove production Agent telemetry. Tag this variant `full-integ`. Keep its
[path filters, merge group and manual triggers](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/workflows/observability-demo.yml#L1-L44).
Only the separate `k3d-observability` lane also has `require-on-every-merge`.
