---
tags: [human_verified, nolimit]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# CI

Every pull request runs static checks. CI selects integration tests from the
changed files. A passing `CI Required` check covers only the selected tests.
[CI](../../.github/workflows/ci.yml) runs ordinary checks and accepts QA Matrix
requests. Only ordinary CI produces `CI Required`. The [lane action](../../.github/actions/run-ci-lane/action.yml)
checks the job, matrix position, lane and file before setup. Each job keeps
its shared resources through cleanup.
See the [workflow cheat sheet](../reference/cheatsheets/github-actions.md) for
workflow triggers and failure consequences.

<a id="ci-overview-and-configuration"></a>
<a id="ci-configuration-and-testing"></a>
<a id="overview"></a>
<a id="checks-and-gates"></a>
<a id="tests"></a>
<a id="production-observability-lane"></a>
<a id="special-cases"></a>
<a id="pr-exceptions"></a>
<a id="qa-matrix"></a>
<a id="qa-matrix-advisory"></a>
<a id="openshell-file-coverage"></a>
<a id="scenarios"></a>
<a id="local-inputs"></a>
<a id="outcomes-and-recovery"></a>
<a id="full-integration"></a>
<a id="manual-full-integration-lanes"></a>
<a id="observability-demo"></a>
<a id="qualify-a-published-release-for-staging"></a>
<a id="local-k3d-quickstart-on-a-fresh-runner"></a>
<a id="tests-in-each-workflow"></a>
<a id="github-actions"></a>

The Kubernetes/Codex advisory matrix includes [Vault-backed Gateway credentials](vault.md#real-agent-delivery). The focused `vault-token-service` lane verifies custody against operator-provided disposable Vault and Kubernetes authentication.

## Checks

### What blocks merge or release?

- **Merge into `main`** requires [CI Required](ci/required-checks.md). It checks
  the static results and the selected test lanes. It is the only required status check.
- **Standalone container and CLI publication** requires the entire CI run for the push to
  `main` and its `CI Required` check to pass for the exact release commit.
  [First Agent Smoke](ci/first-agent-smoke.md) uses a simulated model provider.
  Its failure blocks publication when selected, but does not block merge.
  Container preparation also requires [native image checks](ci/required-checks.md#scenarios).
- [Release OCE](../release/README.md) requires approval. A full release
  requires `Full Integration / Full Integration Aggregate` to pass for `lane=all`
  at the selected source SHA in the release run. It can qualify any commit in protected `main`
  history without prior push CI. [Image-only publication](../release/README.md#publish-images-only)
  skips Full Integration and requires native image checks.

### When does ordinary CI run integration tests?

| Change or event                                                                            | Tests selected in addition to static checks                                |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Allowlisted docs-only PR or verified forward docs-only push to `main`                      | None                                                                       |
| PR limited to eligible tests and related edits                                             | The lanes that own those tests and, for TypeScript, the type-checking lane |
| Other PRs, other pushes to `main` (including test-only pushes), merge groups and manual CI | All ordinary CI lanes and First Agent Smoke                                |

In `full` mode, CI selects the 21 lanes tagged
[`require-on-every-merge`](scenario-taxonomy.md#read-the-selection-tags).
This includes PostgreSQL, container and Kubernetes tests.
Unverified changes require full CI.
Manual CI also runs native image checks. See the [selection rules](ci/required-checks.md#trigger)
and [lane coverage](ci/required-checks.md#scenarios).

The manually prepared `sandbox-github-actions` QA scenario runs real OpenShell
and Strands Box Agents against an authorized GitHub Actions job and artifact.
It compares downloaded bytes with independent references and is not selected by
ordinary CI or hosted advisory jobs. See [its prerequisites](sandbox-github-actions.md).

### When do separate integration workflows run?

Use [QA Matrix Requests](../../.github/workflows/qa-advisory.yml) for Advisory
and Full Integration. It selects the request and calls `ci.yml`. A push to
`main` starts ordinary CI. Each automatic test configuration belongs to one
tier. Both schedules can repeat on the same commit. Neither schedule blocks
merge or qualifies a release.

| Tier      | Trigger                                                                                      | Test selection                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Mandatory | [CI Impact](#when-does-ordinary-ci-run-integration-tests)                                    | Up to 21 required lanes. Full CI also runs First Agent Smoke outside the merge gate.                                        |
| Quality   | [QA Matrix Advisory](ci/qa-advisory.md#trigger) every 6 hours on `main`                      | 21 jobs, including local k3d installations and native Podman.                                                               |
| Full      | [Full Integration](ci/full-integration.md#trigger) every 12 hours on eligible `main` commits | 16 lanes in the aggregate and a separate [populated OpenShell upgrade](ci/full-integration.md#populated-openshell-upgrade). |

For a manual **QA Matrix Requests** run on `main`, choose one selection.

- **Advisory** uses the default `lane=advisory`. Leave the filters blank for
  all Advisory jobs. Use [`paths`](#select-qa-advisory-by-feature) or one
  `test_file` to narrow the request. Look for jobs under `Quality /`.
- **Full Integration** requires [one supported lane or `lane=all`](ci/full-integration.md#run-a-protected-integration-lane)
  and team approval. Leave both Advisory filters blank. Look for jobs
  under `Execute /`. The workflow rejects mixed requests before setup.

On an eligible PR, use the [Advisory labels](ci/qa-advisory.md#trigger) or
[request the full suite](ci/full-integration.md#run-the-full-suite-on-a-pr)
with `full-integ` and team approval. The [Advisory test map](../../specs/rfcs/20261130-integration-test-strategy/advisory.md)
records the original scenario assignments. [Release OCE](../release/README.md)
calls `ci.yml` directly for its own full suite, including
[live model and Slack tests](ci/full-integration.md#scenarios).

Other workflows keep their own triggers.

- [Merge QA](#run-merge-qa) runs extra Advisory checks only on request for a
  merged PR at the tip of protected `main`. Merging a PR never starts it.
- [Observability Demo](ci/observability-demo.md) runs for relevant PR and `main`
  changes, merge groups and manual dispatches.
- Direct End2End requests run [one bootstrap](#run-a-bootstrap-check) or [one First Agent journey](#run-first-agent)
  on an approved manual request. Only the First Agent journeys accept reviewed PR labels.
- [Local k3d Quickstart](ci/k3d-quickstart.md) runs manually on protected `main`
  or on a designated development-branch push that matches the reviewed commit.

For account-creation races, see the
[PostgreSQL account provisioning checks](../flows/local-password-authentication.md#debugging-and-verification).

Published-image qualification is a [release operation](../release/README.md#release-guides).
It does not establish CI test coverage or staging installation readiness.

### Run a bootstrap check

Open [End2End](../../.github/workflows/end2end.yml) on protected `main`. Choose one
pair below. The dispatcher must [approve the run](ci/configuration.md#environments)
as a member of the required team. Start a fresh dispatch to retry.
An unsupported pair fails before image preparation.

| Scenario        | Target           | What must pass                                                                                                                                                                                                                                            |
| --------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap/k3d` | `local-k3d`      | Follow [local setup](../guides/deploy/local-setup.md). Read the ready default Namespace through the API. Sign in to the Console and open the empty Agents page. Remove the local cluster and its state. Leave the default kubeconfig unchanged.           |
| `bootstrap/k8s` | `standalone-k3s` | Install on a fresh K3s server outside k3d. Check PostgreSQL with TLS, migrations, the installed controller, operator access, tenant permissions and allowed and denied API traffic. Remove the installation and verify that the same host still responds. |

Both paths use images from the same commit, run and attempt. Each uses
one disposable hosted runner for installation and cleanup. The Kubernetes
path starts a privileged K3s container there. The runner discards the host
after the check. Neither path takes an external kubeconfig or model credential.

Read the job summary for the selected path, target, commit, run, attempt,
step results and verified namespace UIDs. Private logs stay on the runner.
Missing proof or failed cleanup fails this check. It cannot block a merge
or qualify a release. Both [direct calls](../../scripts/ci/direct-test-callers.json)
have empty run tags. The existing quickstart still checks onboarding, Linear and recall.

<a id="run-first-agent-by-api" class="anchor-alias"></a>

### Run First Agent

Choose one path. Each path uses the same service checks and cleanup.

| Scenario              | PR label                  | Actions under test                                                                                                                           |
| --------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `first-agent/api`     | `e2e-first-agent-api`     | Create, configure and deploy the Agent with OCC HTTP requests. Use Gateway chat.                                                             |
| `first-agent/console` | `e2e-first-agent-console` | Create the Agent in Console. Save Slack, GitHub and Linear settings, reopen each view and deploy. Use **Open Agent UI** for chat and recall. |

Choose one way to run [End2End](../../.github/workflows/end2end.yml).

- **Protected main** — Select the scenario and `local-k3d`. [Approve your dispatch](ci/configuration.md#environments).
- **Pull request** — A member of `@openclaw/maintainers-oce` can request one
  scenario on a ready PR from this repository. [Verify both parents](ci/configuration.md#verify-pr-source-before-labeling).
  Review the workflow and all code that will run with the test accounts.
  Apply the matching label. Check the scenario, head and merge commits in the run summary.
  The same member must approve `integration-end2end-pr` in **Review deployments**.
  Reject an unexpected workflow, commit or requester. The merge commit supplies
  the workflow, setup and test code. GitHub enforces the team review.
  Keep the label until the run ends, then remove it. For a new commit or retry,
  repeat the review and apply the label again. A push does not renew approval.

The job shares the Slack Live queue. It uses one fresh k3d installation,
one Namespace and one dedicated Codex Agent with OpenShell. It has no
merge or release tag. It does not replace First Agent Smoke or the quickstart.

Prepare the following test accounts in `integration-main` for dispatches.
For a PR, configure [the separate PR environment](ci/configuration.md#environments).
Replace each `OCE_` or `OCC_TEST_` prefix with `OCE_PR_` and add `OCE_PR_` to
the three Slack secrets. For example, use `OCE_PR_QUICKSTART_CODEX_PAT`,
`OCE_PR_QA_CODEX_MODEL` and `OCE_PR_SLACK_SENDER_TOKEN`. An absent PR
input fails the run. Keep release credentials out of PRs.
On `main`, store tokens and keys as secrets and other settings as variables.
For PRs, store only the model and the two account confirmations as variables.
Store all other PR inputs as secrets to keep test identities out of job logs.

- **Codex and Linear** — Use `OCE_QUICKSTART_CODEX_PAT` for a test account with
  a connected Linear test team. Set `OCC_TEST_QA_CODEX_MODEL` and
  `OCC_TEST_LINEAR_TEAM_ID` for the approved model and the team with key `OCE`.
  Set `OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES=1` and
  `OCC_TEST_FIRST_AGENT_LINEAR_CONNECTED=1` only after you verify the account
  allows the required profile and has access to that team. These settings
  confirm prerequisites. The run still requires a successful model turn and
  a matching Linear tool result.
- **Slack** — Reserve the [Socket Mode app and separate sender](slack.md#slack).
  Set `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_SENDER_TOKEN` and
  `OCC_TEST_QA_SLACK_CHANNEL_ID`. Both bots must be able to read the thread
  and delete their own test messages. The run posts two real mentions.
  Keep other consumers offline until cleanup finishes.
- **GitHub** — For `main`, use an App with read access to contents and metadata
  only. For a PR, use the approved shared test App. Its key permits writes
  to contents, issues and pull requests, and reads of metadata, checks and
  statuses. The runner and OCC handle that key. Approve only code trusted
  with those permissions. The observer requests only metadata and contents
  reads. The Agent can read the first repository, including the associated
  API data on a PR. A write grant fails the check.
  Use one installation with exactly two private test repositories in the
  same account. Set `OCE_FIRST_AGENT_GITHUB_APP_KEY`,
  `OCE_FIRST_AGENT_GITHUB_APP_ID`, `OCE_FIRST_AGENT_GITHUB_INSTALLATION_ID`,
  `OCE_FIRST_AGENT_GITHUB_REPOSITORY` and `OCE_FIRST_AGENT_GITHUB_DENIED_REPOSITORY`.
  The first repository needs `oce-api.txt` and `oce-slack.txt` on its default
  branch. Give each file a different synthetic value consisting of
  `oce-fixture-`, 32 lowercase hexadecimal digits and a line feed. Use no
  private data in either repository. The observer checks both. The Agent
  receives read access to the first only.

The job saves a preference and checks a reply in Slack. It disables
streaming for this Agent so each thread gets one final reply. It then verifies
a Git read, denial for the second repository and a Linear team lookup.
A new Slack thread must return a fresh Git digest and a synthetic Linear
label. Both need matching tool evidence. The original chat must recall
the preference after redeployment.

Check the summary for the commit, attempt, cleanup and ID fingerprints.
The Console result also identifies the saved views that the browser checked.
If the browser loses a deployment response and shows **Outcome unknown**,
the test checks for exactly one new version of the same Agent. It opens
that version in the Console and verifies the deployment. It never submits
the request again. An HTTP refusal or a missing version fails the test.
The runner keeps account setup and service checks separate from browser actions.
It does not upload page content, screenshots or chat history.
If the runner stops the journey, the cleanup step checks for the cluster
and removes messages that match the recorded sender, bot and test marker.
On failure, check the last stage. Use the reported source line or OCC
failure code if available. If the Codex model check fails, look for the
error class and the OpenShell decisions for account, catalog and
inference requests. An allowed request does
not prove that the model replied. The job omits provider responses and
unknown values. Confirm the test threads, grants and
installation are gone before requesting another run. An interrupted
cleanup or missing evidence fails the job. Never copy private runner
files into an issue.

## Setup and execution

<a id="ci-configuration"></a>
<a id="configuration"></a>
<a id="shared-settings"></a>
<a id="environments"></a>
<a id="integration-environments"></a>
<a id="setting-overrides"></a>
<a id="local-runner-overrides"></a>
<a id="cleanup-command-deadlines"></a>
<a id="select-immutable-images-for-local-preparation"></a>

- [Configure CI](ci/configuration.md): repository settings, protected environments,
  credentials, images, and runner overrides.

<a id="find-test-coverage"></a>
<a id="results-and-cleanup"></a>
<a id="test-scenarios"></a>

- [Find and run test lanes](ci/run-lanes.md): locate a test's manifest, audit
  registration, and prepare and clean up local runs.

<a id="no-github-workflow-entrypoint"></a>
<a id="manually-selected-lanes-without-github-workflows"></a>

- [Manual tests](manual-tests.md): select lanes without GitHub workflows and
  complete their setup requirements.
- [Verify sandbox egress](sandbox-network-policy.md) on OpenShell and Strands Box.
- Run [`openshift-restricted-v2`](openshift-restricted-v2.md) on a prepared,
  disposable OpenShift Installation. QA Advisory does not select this scenario.
- Run [`scim-staging`](../guides/deploy/scim-users.md#test-a-disposable-staging-installation)
  only on a disposable Installation. This QA scenario verifies User and Group
  provisioning and checks that deleting a User clears membership.

<a id="guides"></a>
<a id="run-a-protected-integration-lane"></a>
<a id="run-the-hosted-local-installation-lane"></a>

- [Run Full Integration](ci/full-integration.md#execution) on a reviewed PR
  or select a hosted lane on `main`.
- [Document a CI check](../contributing/ci-check-template.md): use the shared
  template when changing coverage documentation.

### Register a test under a scenario

Find the caller's expected result in the [scenario taxonomy](scenario-taxonomy.md).
Use the same path across Presets and installations. If the result needs a
[new scenario](scenario-taxonomy.md#add-or-change-a-scenario), update the taxonomy
and [`qa-scenarios.json`](../../scripts/ci/qa-scenarios.json) together.

In the [owning lane](../../scripts/ci/test-suites.json), add the test title
to the file's `ownership.cases`. For example, both checks below use one flow.

```json
{
  "ownership": {
    "cases": {
      "resume a private conversation": "agent/chat",
      "deny another user's request for the conversation": "agent/chat"
    }
  }
}
```

- For Advisory files, keep `expectedTests` and case names together. Use
  `supportingChecks` for checks under the same fixture. For the [QA matrix](../../scripts/ci/test-suites/qa-matrix.json),
  register selectors in `ownership.selectors`. Keep each selector in the
  [existing installation](../../scripts/ci/qa-advisory.mjs) for its configuration.
- For baseline and browser lanes, use `ownership.scenario` for a file with
  one flow. For a mixed file, assign each title in `ownership.cases`, including
  imported registrations and required `expectedTests`. If a generator has no
  fixed list of titles, use the family key that the check reports, such as
  `generated: tests/browser/history.mts :: row.name`. All rows under that key
  must support one outcome. Split a generator that tests independent outcomes.
  Keep case owners while the file still contains tests for different flows.
- For [installed tests](#read-installed-test-results), use one file owner or
  enter each actual test title in `ownership.cases`. Include imported tests,
  each generated row and each required title in `expectedTests`. Use the title
  from the result JSON. A helper that the file never calls adds no test.
- For [Go and interface sketches](../../scripts/ci/baseline-direct.json),
  use the source path as the key and put `scenario` or `cases` directly under
  it. Use Go function names for mixed files. Subtests inherit their parent's
  owner. Omit files that only provide helpers or `TestMain`. Assign imported
  sketch cases to the file that runs them. CI follows relative imports inside
  `scripts/interface-sketches/`.
- For other lanes, use `ownership.scenario` only if the whole file belongs
  to one flow. Use `targetWorkflow` set to `end2end` inside `ownership` for
  a cataloged journey. This does not change when it runs.
- Extend a shared fixture first. A new lane, an extra OpenShell or local k3d
  job, a self-provisioned file, or an added call to `createQaInstallation`
  or `prepareQaPluginCatalogs` needs an
  `ownership.isolationReason` that explains the incompatibility.
  [Register cleanup on acquisition](fixtures-and-scenarios.md). Check that
  shared teardown runs once after all users stop, including after failure.

Run both checks from the repository root against the target branch.

```sh
node scripts/ci/run-tests.ts audit
node scripts/ci/check-test-ownership.ts "$(git merge-base HEAD origin/main)"
```

`CI Required` includes both checks. The first checks file registration.
The second checks owners, [run tags](scenario-taxonomy.md#read-the-selection-tags), matrix
configurations, new registrations and fixture sharing. For a new lane, set
[`runTags`](../../scripts/ci/test-suites.json) to match its callers. Use
`[]` for a lane outside both groups. The [selector](../../scripts/ci/suite-selection.ts)
builds `ci` and `full` in tag order. The `openshell` caller also selects
`openshell-private-model`. Register mandatory runners in [CI](../../.github/workflows/ci.yml)
and check [Full Integration jobs](ci/full-integration.md#scenarios).
For a [direct call](../../scripts/ci/direct-test-callers.json), record the
source, command (`entry`), configuration, executor and tags. Identify the
scenario, owner file or selected files. Use [QA Matrix or End2End](../../scripts/ci/direct-tests.ts)
inside the existing job. The job keeps its setup, credentials, evidence,
failure rules and teardown. Use `local` for local commands and `build` for
upstream bridge tests in Docker builds. Check generated rows and cleanup
in the run. The audit cannot discover every command embedded in a script.

### Compare test selections

Run `node scripts/ci/preview-test-tiers.ts --summary` from the checkout to compare
test jobs, file runs and selectors without starting a workflow.

- `live.mandatory` lists 621 file runs in 21 lanes before CI Impact filters them.
  `live.fullCi` also counts Smoke. It shares the runtime image and keeps its own installation.
- `live.quality` lists 25 file runs in 21 jobs.
- `live.full` lists 33 file runs in 17 scheduled jobs, including the separate
  [populated OpenShell upgrade](ci/full-integration.md#populated-openshell-upgrade).
- `explicitFull` lists 656 file runs in 37 jobs for an explicit `all` request
  at this checkout. A release uses the selected commit's suite.

Omit `--summary` to inspect the file order, installations, direct callers,
aliases and selectors. `explicit` separates `all`, 13 focused Full Integration
requests, labels, manual Advisory and releases. A direct caller or selector can
already belong to a listed job. Do not add those counts to job totals.

Compare the configuration as well as the filename. When Mandatory selects
`checks-baseline-2`, it runs all 173 files, as does an explicit `lane=all`
request at this checkout. [Scheduled Full](ci/full-integration.md#scenarios)
selects only the OpenShell predecessor upgrade in that lane. A push starts
the upgrade from the previous branch tip (`push.before`). The schedule uses
the first parent (`HEAD^1`). These commits can differ after a multi-commit push.

### First Agent support checks

When automatic CI selects `checks-baseline-2`, [First Agent startup](../../tests/integration/first-agent-startup.test.ts)
runs [13 shared checks](../../tests/integration/local-first-agent-support-cases.mjs).
Two check model selection and discovery under `agent/first-start`.
Eleven check failure reports under `agent/diagnose`. Each parent and child
must pass once. If CI Impact skips the lane, neither schedule makes up the run.

Scheduled Quality and Full keep the live OpenShell tests on Compose and
Kubernetes. Full also keeps the k3d model test. They omit only the shared
checks. The runner sets `OCC_TEST_FIRST_AGENT_SUPPORT=mandatory` for these
files and automatic startup. Do not set it yourself.

To repeat the diagnostics, [select `agent/diagnose`](#select-qa-advisory-by-feature).
Local and explicit runs keep the checks with each selected live test file.
An explicit Full run at this checkout runs them in all three files and
skips them in startup. A support check alone cannot prove a live Agent works.

### When baseline tests run

[Ordinary CI](ci/required-checks.md#scenarios) selects the existing baseline
and browser lanes. Node.js integration, conformance and docs tests share those
lanes. The [lane action](../../.github/actions/run-ci-lane/action.yml) runs
[Go tests](../../scripts/ci/go-test.ts) in the first baseline lane. A skipped
required test fails the lane. The OpenShell chart test still requires the
`openshell_chart_integration` build tag.

The [Interface sketches workflow](../../.github/workflows/interface-sketches.yml)
runs its own tests on pull requests and pushes to `main` that change the
sketches, Credential Proxy assets, controller or package sources, or that
workflow. Its Linux job fails on a skip or TODO. A local run on another
platform skips the Linux pipe test. Scenario assignment does not add an
Advisory job or change the merge gate.

### Read installed test results

CI, Advisory and the demo share the [lane action](../../.github/actions/run-ci-lane/action.yml).
Advisory verifies job position, configuration and shared image before setup and at result verification.

Open the selected [ordinary CI lane](ci/required-checks.md#scenarios) and
download its `ci-results-<lane>` artifact. Read `files[].tests[].scenario`
beside the title and status. The same path can appear in several lanes.
Compare each lane and configuration separately, including its source SHA,
required cases and cleanup. A passing variant cannot qualify another.

- Baseline and browser jobs match generated titles to the registration's
  source file, line and column. Child checks inherit their parent test's
  scenario. A missing or conflicting owner fails the file.
- PostgreSQL, image, Kubernetes, logging, repository credential and Keycloak
  tests keep their existing jobs. A subtest uses its own assignment if present.
  Otherwise, it inherits its parent's owner. A suite cannot assign one owner
  to its children. A result without an owner fails the file.
  The [Azure database check](manual-tests.md) still needs a prepared identity.
- [First Agent Smoke](ci/first-agent-smoke.md#scenarios) reports three flows in
  one job summary. The job uses one installation and controlled services.
- The [observability demo](ci/observability-demo.md#results-and-limits) needs the
  installed Grafana check and three dashboard images. Its chart and guide tests
  alone cannot complete `observability/dashboard`.

These paths describe results. They do not add jobs to QA Advisory or grant
access to credentials.

### Select QA Advisory by feature

Preview the jobs for a topic such as `agent` or a scenario such as `agent/chat`.
Use `all` to list every hosted Advisory scenario, its cases and its configurations.
The preview reads the [suite manifests](../../scripts/ci/test-suites.json) in
your checkout. It starts no jobs and needs no credentials.

```sh
node scripts/ci/qa-advisory.mjs --paths agent,agent/chat
```

Use `agent/chat` for chat or `agent` for all Agent scenarios. Either selection
runs [HTTP chat](agent-http-chat.md) once per Preset (Codex and OpenClaw) on
each installation (Compose and Kubernetes). Selecting both adds no jobs.
The preview also lists the shared browser, routing and OpenShell checks.

To run the selection on protected `main`, use [QA Matrix Requests](ci/qa-advisory.md#trigger).
The workflow reads the manifests at the selected commit. The job environments,
permissions and approval rules still apply.

```sh
gh workflow run qa-advisory.yml --repo openclaw/openclaw-enterprise --ref main \
  -f lane=advisory -f paths=credentials/manage-source,installation/remove-namespace
```

Use whole path segments. A topic includes its descendants. Separate paths with
commas and leave `test_file` blank. Empty list entries, unknown paths and
selections available only on prepared installations fail before setup.
Keep using [file and case filters](ci/run-lanes.md) for diagnosis and
[matrix selectors](ci/qa-advisory.md#select-scenarios) for local installations.

The example selects both results of `console-secrets`. The test runs once on
Compose with Codex and once on Kubernetes with Codex. Related checks share
each installation and its cleanup. Standard and Vault startup credentials
require separate installations. Each OpenShell file keeps its own VM.
If multiple routing files match, one job runs the whole routing lane on one
cluster. The preview shows an empty `file` for a whole lane.

Job names show the selected scenario paths and the setup. For example,
`Quality / QA matrix (agent/chat · compose / OpenClaw)` runs chat on one installation.
Paths with direct results come before paths with only supporting checks.
To keep names near 100 characters, the workflow shows at least one complete
path and counts any remaining paths as `+N`. A path can appear in several jobs.

Check **Selected QA Advisory evidence** in each job summary for the full list
of paths, cases and supporting checks. Match the commit,
run, attempt and configuration. A failed sibling or missing cleanup fails the job.
Only requested checks count. A passing job cannot establish an entire scenario
across other jobs. The [existing merge and release checks](#checks) still apply.

In each cell's [`matrix.json`](ci/qa-advisory.md#results-and-limits), match the
`agentIds` on each feature check to the deployment and cleanup. A shared
deployment or cleanup has no feature path. The job summary omits Agent IDs.

| Caller                            | Required evidence                                                                                                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `http-chat`                       | The first ID identifies the deployed Agent. The second identifies the peer that tests isolation. Each has one cleanup.                                                                           |
| `console-secrets`                 | `credentials/manage-source` checks Source use and deletion. `installation/remove-namespace` checks the blocking Agent on the same installation.                                                  |
| `model-ui`                        | `agent/chat` verifies the live reply. `agent/switch-model` requires a turn with the configured provider. Podman uses a dedicated Harness. The focused Kubernetes label uses an embedded Harness. |
| `agent-audit`                     | `observability/trace-audit` links authorized reads to the deployment.                                                                                                                            |
| Gateway startup with either store | `credentials/start-gateway` checks authorization, delivery and Secret removal before the stage ends.                                                                                             |

For [OIDC](ci/qa-advisory.md#results-and-limits), check the `gateway-routing`
result. The access test owns withdrawal and regrant. Its five child tests cover
enrollment, linked sign-in, a paused automation, chat and recovery. They share
users and a live Agent. Select `automation/manage-schedule` to credit the
automation alone. All five children must still finish. For diagnosis, use
`--file tests/integration/oidc-agent-chat-k3d-real.test.ts`.

### Run Merge QA

Use [Merge QA](../../.github/workflows/qa-merge.yml) to check specific features
on selected configurations after a merge. You need permission to dispatch the
workflow in `openclaw/openclaw-enterprise`. Set `MERGE_SHA` to the merged PR's
40-character lowercase commit SHA. It must be the tip of protected `main` when
you dispatch the workflow.

```sh
gh workflow run qa-merge.yml -R openclaw/openclaw-enterprise --ref main \
  -f merge_sha="$MERGE_SHA" \
  -f paths='agent/chat@compose/Codex,credentials/start-gateway@kubernetes/Codex/Vault'
```

This runs HTTP chat on Compose with Codex and Gateway startup with Vault on
Kubernetes with Codex. Check `Extra QA /` for [results and cleanup](ci/qa-advisory.md#results-and-limits).
Advisory's credential and approval rules apply. These jobs cannot cancel or
replace `CI Required`, block publication or qualify a release.

For `paths`, separate pairs with commas. Each pair has the form
`topic@configuration` or `topic/scenario@configuration`. Use complete
[topic or scenario paths](scenario-taxonomy.md#choose-a-scenario) and match
the configuration exactly, including case. A topic selects its descendants
only on that configuration.

| Advisory job                                                                                                                            | Configuration after `@`                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [Matrix](../../scripts/ci/test-suites/qa-matrix.json)                                                                                   | Use a selector's `advisory` entry. The standard choices are `compose/Codex`, `compose/OpenClaw`, `kubernetes/Codex` and `kubernetes/OpenClaw`. |
| Vault or native Podman matrix                                                                                                           | Use `kubernetes/Codex/Vault` for Vault or `compose/OpenClaw/Podman/OpenShell` for the Podman browser.                                          |
| [OpenShell](../../scripts/ci/test-suites/openshell.json) or [local k3d](../../scripts/ci/test-suites/dev-up-k3d.json)                   | Use the file's full repository path, as in `agent/first-start@tests/integration/local-first-agent-openshell-real.test.mjs`.                    |
| [Gateway routing](../../scripts/ci/test-suites/gateway-routing.json) or [local Podman](../../scripts/ci/test-suites/dev-up-podman.json) | Use the lane name, as in `agent/chat@gateway-routing` or `installation/initialize@dev-up-podman`.                                              |

Every pair must match. Merge QA rejects blank entries, `all`, partial names
and unavailable pairs before setup. For example, `agent/switch-model@kubernetes/OpenClaw`
is unavailable because it requires the `qa-openclaw-model-ui` PR label.
Merge QA accepts only `merge_sha` and `paths`. Use
[QA Matrix Requests](#when-do-separate-integration-workflows-run) for `test_file` or `lane`.

Overlapping pairs share setup and cleanup. Each selected matrix case runs
once per configuration. File jobs run whole files. If several routing files
match, the whole lane runs on one cluster. Only requested outcomes count.

GitHub must confirm that a PR merged into this repository's `main` at the
supplied SHA. The workflow, event and checkout must match that SHA.
Merge QA accepts only the first attempt by the original human dispatcher.
To retry, check the current merge and send a new request.

### Platform Driver

Run both [Platform Driver](../reference/drivers/platform.md) cases on disposable
[Kubernetes infrastructure](kubernetes.md#kubernetes-model-turns-and-secrets).
Prepare the Gateway routing lane with Codex seccomp support, a fresh migrated
database and an authorized model. Use its environment for the native case.

```sh
OCC_TEST_QA_MATRIX=1 OCC_TEST_QA_INSTALLATION=kubernetes \
OCC_TEST_QA_PRESET=Codex OCC_TEST_QA_SCENARIOS=platform-driver \
node --test tests/integration/qa-matrix-real.test.mjs
```

Repeat with `OCC_TEST_QA_SCENARIOS=platform-driver-openshell` in the prepared
[OpenShell lane](openshell.md). Use a separate database. Both cases must pass
without skips and complete teardown. The [QA planner](#select-qa-advisory-by-feature)
selects both with `--paths drivers/platform`. On a single k3s server,
leave `OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS` unset to discover
the API server's Pod proxy source on `cni0`. The grant covers only that
IPv4 address. An explicit setting takes precedence.

#### Check the results

Both cases use real model turns. Check that the Gateway reads a fresh
service receipt and cannot write the shared output. The dedicated Harness
must receive no Platform mounts or extension code. The broker checks projected
identity with Kubernetes TokenReview. Qualify Kerberos separately.

Both cases deploy the [inline example](../../specs/rfcs/20261217-gateway-extensions.md#write-a-file-through-the-paired-node).
Compare the source digest in the saved revision, audit event, immutable snapshot
and Gateway module. Read `media/inbound/openclaw-staged-example/payload.bin`
directly in the Harness workspace. Check for `00 01 02 ff`, then change
only the Gateway input and verify the new bytes on the same revision.
Count file writes across unchanged polls and a node reconnect. Expect no
duplicates while connected and one fresh write on reconnect.
Both cases start an extension whose service fails. Confirm the live
registry reports `service-failed` and the Gateway stays unready. OCC can
set `activeRevisionId` before activation. Check the deployment result,
then verify the Worker clears the pointer and removes the failed
revision's workloads and snapshot.

The Harness holds a Linux read lease on a separate test file. A lease
break signal confirms that File Transfer has started the overwrite.
OpenShell requests Stop at that point. Native Kubernetes requests a
replacement. After detach, check that the new Gateway has no extension
directory, the Harness retains the last confirmed update and the retired
service cannot overwrite the successor's file.

Check stored deployment audit events in both cases. Guarded receipt replay
must produce no second success event.

The native case also verifies rotation, expiry, probes, denied routes and
revision cleanup. It disables a disposable human account through the account
API. It uses local passwords and does not contact an external identity provider.

- During a Worker outage longer than 150 seconds, remove only the deployer's
  `deploy` grant. A new deployment must fail. The serving Gateway must
  answer a model turn after a sidecar restart.
- On recovery, verify refusal of the queued detach and a successful
  maintenance pass on the same revision. Check the Gateway Pod UID,
  container ID and another model turn. Disable the account separately
  while a replacement waits. Check refusal and continued service again.
- Revoke a required Source grant on a different Agent. Verify that only
  that revision drains. Withdraw a startup Source on its successor. Verify
  that Stop retires the credential.
- Remove a registration and hold a revision ConfigMap with a finalizer.
  Release it and verify retry removes the copy and grant. Check failed and
  stale candidate cleanup, successor survival and detach. Preserve operator
  inputs. Check selection and cleanup IDs, redaction and a single cleanup
  event after repeated retirement.

### Measure QA Advisory time

For a complete Advisory run, open **QA Matrix Requests**. Under `Quality /`,
check **Select advisory QA**, **runtime-artifact / Build ordinary CI runtime**
and 21 test jobs. Other branches of the workflow can appear as skipped.
Every selected job must run.
The producer and 15 independent jobs can start together.
The browser and five OpenShell jobs import the verified runtime. Fewer than two
eligible jobs use their own builds. Installers, Podman and source-build checks
keep their existing setup. Each test job has its own VM and cleanup journal.
The six QA Matrix jobs use six installations for 11 selector and configuration pairs.

The producer receives no model credentials. The browser and shared OpenShell
jobs use `actions: read` to download the archive by ID. Check the run, tested
commit and producer attempt. A retry can use an earlier attempt of that run.
If the one-day archive expires, rerun the producer and consumers together.
An import failure stops that job. See [image verification](../flows/github-actions-testing/preparation.md).

Check **QA phase timing** and the final job result. The timing file covers
setup, execution, cleanup and result handling inside the lane action. Checkout,
credential setup and later uploads or credential removal can fall outside it.
Missing timing, required checks or cleanup results fail the Advisory job.
Inspect the timing file even after a failure.

For a completed full PR run, use the tested checkout and a new directory.
Set `RUN` and `ATTEMPT` to the numeric run ID and attempt. Copy `MERGE_SHA`
from the selection summary after you verify the PR parents.

```sh
repo=openclaw/openclaw-enterprise
dir=$(mktemp -d)
api="repos/$repo/actions/runs/$RUN/attempts/$ATTEMPT"
gh api "$api" > "$dir/run.json"
gh api "$api/jobs?per_page=100" > "$dir/jobs.json"
gh run download "$RUN" -R "$repo" -p "qa-timing-*-attempt-$ATTEMPT" -D "$dir"
printf '%s\n' "$MERGE_SHA" > "$dir/merge-sha.txt"
node scripts/ci/qa-advisory-budget.mjs observe "$dir"
```

`observe` reports pickup, the longest test job, cleanup, runner-minutes and
peak jobs by runner pool. It never qualifies a merge. Elapsed time starts at
workflow creation and ends at the final run update. Retries keep the original
start time. Runner-minutes cover the selected attempt only.

Use the same files for complete `main` runs. Omit `merge-sha.txt`. For a manual
run, save the selection summary JSON as `selection.json`. Use the same test
plan for all runs. Check each run against its selected cases and configurations.

- For `cold DIR`, confirm an empty cache independently. Add `cold.json` with
  string fields `runId`, `attempt`, `sha` and `evidence` (a link to the cache
  evidence), plus `"cold": true`. The tool checks the record. It cannot inspect
  the cache.
- `burst DIR1 … DIR7` requires seven full push runs within 20 minutes.
  Each must finish in less than 1,200 seconds. Advisory has no push trigger,
  so scheduled and manual runs cannot supply this evidence.

### Native Podman advisory

The `dev-up-podman` lane uses native rootful Podman and the pinned
`podman-compose` version. It checks rollback after failed and blocked
initialization and an interrupted build. It also checks private Envoy routing
from the fixture's pinned Compose addresses. The accompanying QA matrix job
runs OpenClaw `model-ui` on Compose with OpenShell. It checks a real model turn,
Console sign-in and the native Agent UI over trusted TLS.

Full Advisory runs both jobs. A manual path selection can run either job.
The required checks omit this lane, and a fork
PR cannot select it. For local prerequisites, see the [rootful Podman setup](../guides/deploy/local-kubernetes-development.md#start-the-openshell-fail-closed-profile)
and the [lane manifest](../../scripts/ci/test-suites/dev-up-podman.json).
