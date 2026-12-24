# Test scenario taxonomy

Choose the path that describes the result a caller needs. Use **QA Matrix**
for one feature and **End2End** for a complete use case across features.
[Preview QA Advisory jobs](ci.md#select-qa-advisory-by-feature) to see which
scenarios can run on hosted installations. A catalog entry alone does not
show that a test runs or passes.

## Choose a scenario

A **topic** names a feature. A **scenario** describes one flow through that
feature. In `{topic}+/{scenario}`, each slash separates path segments.
The last segment names the scenario. Give each test one scenario.

- Use `agent/chat` when the user resumes a private conversation. HTTP, browser,
  storage and denied access checks can all support this result.
- Use `drivers/sandbox/openshell/git-access` when the test checks Git permissions
  in OpenShell. Chat that happens to run in OpenShell still uses `agent/chat`.
- Use `first-agent/console` when the user sets up several features together in
  the Console. The API procedure has its own path, `first-agent/api`.

Keep retries and failure cases with the flow they support. Split independent
outcomes into separate scenarios. Scenarios can share helpers and
[fixture setup and teardown](fixtures-and-scenarios.md#own-resources-and-time).

For [Merge QA](ci.md#run-merge-qa), pair each path with one Advisory
configuration. For example, `agent/chat@compose/Codex` selects HTTP chat
on that installation. `agent@compose/Codex` selects matching Agent scenarios
there. The part after `@` selects where to run the checks. It does not change
the scenario name, its owner or its automatic tier.

## Read the selection tags

Each test inherits its lane's [`runTags`](../../scripts/ci/test-suites.json)
for that configuration. The tags define which requests can select the lane.
They grant no access to credentials. Use [QA Matrix Requests](ci.md#when-do-separate-integration-workflows-run)
for Advisory or Full Integration. The same scenario can appear in both
requests with different presets or fixtures.

- `require-on-every-merge` selects the 21 ordinary lanes in `full` CI mode.
  These lanes form the `ci` group. They must match the runner table
  and runtime image fixture. Keep
  [PR impact selection and docs exceptions](ci.md#when-does-ordinary-ci-run-integration-tests).
- `full-integ` selects [Full Integration cases](ci/full-integration.md#scenarios)
  across QA Matrix and End2End. The [selector](../../scripts/ci/suite-selection.ts)
  builds the `full` group in tag order. A focused request selects one caller.
- `[]` means neither group. The existing caller selects the test, for
  example a local command or an Advisory label.

Both tags can apply to one case. Each automatic configuration belongs to
[one tier](ci.md#when-do-separate-integration-workflows-run). For example,
Quality runs the local k3d installation jobs. The Full schedule omits them.
An explicit `lane=all` still runs them. A different preset or shared setup
can make the same file a separate configuration.

In Full Integration, `openshell` selects policy and installer jobs. For sources
that include `openshell-private-model`, it also selects separate Codex and
OpenClaw jobs without live model credentials. Each job inherits its source
lane's tags. Older sources keep two jobs.

[Direct callers](../../scripts/ci/direct-test-callers.json) can use the same
file in a different configuration. [Native runtime smoke](../../scripts/ci/direct-tests.ts) selects 27 files
from three manifests. It uses one setup per architecture and keeps its release
conditions. First Agent Smoke runs in full CI mode with neither tag.
Its failure still affects publication. A case can support a scenario
without proving the entire flow. For example, the staged image-pair test
checks controller and broker compatibility. It does not run a model turn.

[Preview the configurations](ci.md#compare-test-selections) to see which
requests share one implementation. An alias of a mixed file must specify
the exact case in `aliasCase`. The Platform Driver selector for OpenShell
runs the Gateway check alone. A shared helper does not make two tests aliases.

The [QA matrix selectors](../../scripts/ci/test-suites/qa-matrix.json) list
the Full Integration configurations under `fullIntegration`. For example,
`model-ui` runs on Compose and Kubernetes with OpenClaw in Full Integration.
Its Podman variant stays in Advisory. The Vault selector has no Full Integration
configuration. Neither the Advisory schedule nor `full-qa` selects the entire
scenario catalog.

## QA Matrix

### Product features

| Scenario                             | Feature                                                            | Expected result                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `agent/chat`                         | [Agent chat](../reference/agent-http-chat.md)                      | A user resumes a conversation and sees the previous turn. Another user cannot read it.                                    |
| `agent/configure-search`             | Harness configuration                                              | An explicit search setting takes effect and survives Pod replacement.                                                     |
| `agent/deploy`                       | [Agent lifecycle](../reference/agents.md)                          | The selected deployment serves requests. Stopping the Agent removes its workload.                                         |
| `agent/diagnose`                     | [Runtime logs](../guides/topics/agent-logs.md)                     | An authorized operator finds the right deployment's logs without exposing credentials.                                    |
| `agent/edit-draft`                   | Agent drafts                                                       | The user saves changes and reopens the draft. A rejected edit leaves the saved version intact.                            |
| `agent/edit-workspace`               | [Workspace files](../guides/topics/workspace-files.md)             | An authorized edit persists. A denied write leaves the file intact.                                                       |
| `agent/first-start`                  | First Agent setup                                                  | A second setup run keeps the same Agent identity. The Agent still answers.                                                |
| `agent/install-skill`                | Agent Skills                                                       | The Harness runs the chosen Skill after a failed update and retry.                                                        |
| `agent/manage-preset`                | [Presets](../reference/presets.md)                                 | Replacing or deleting a Preset preserves existing drafts.                                                                 |
| `agent/open-native-admin`            | Native administration                                              | The authorized user opens the chosen Agent’s administration page. Another user cannot reuse the link.                     |
| `agent/override-harness`             | [Harness execution](../reference/harness-execution.md)             | The selected Harness receives the turn. Removing the grant stops access.                                                  |
| `agent/recover`                      | Agent lifecycle                                                    | After a restart, the caller resumes the correct session. An unidentified caller cannot replay a turn.                     |
| `agent/search-memory`                | [Remote Harness](../guides/topics/remote-harness.md)               | A memory search finds content that exists only in the remote workspace.                                                   |
| `agent/switch-model`                 | Model configuration                                                | The selected provider receives the next turn.                                                                             |
| `api/validate-request`               | HTTP API                                                           | The API returns the requested resource or an actionable error. A rejected request leaves state intact.                    |
| `automation/manage-schedule`         | [Agent automations](../reference/agent-automations.md)             | The user edits and runs a schedule, checks its history and deletes it. The API rejects a stale edit.                      |
| `cli/connect`                        | CLI connection                                                     | The CLI reaches the selected controller with the intended identity. An invalid address stops the request.                 |
| `cli/use-command`                    | CLI commands                                                       | The CLI applies the selected options and prints the requested output. Invalid input stops the command before work starts. |
| `console/apply-theme`                | Console appearance                                                 | The Console displays the configured theme and rejects invalid settings.                                                   |
| `console/navigate`                   | Console navigation                                                 | The user follows a link and returns to the selected view without seeing stale data from another scope.                    |
| `credentials/manage-source`          | [Credential Sources](../reference/credential-sources.md)           | A binding prevents deletion of the Source. Removing the binding permits deletion.                                         |
| `credentials/manage-template`        | Credential Templates                                               | The user saves a valid Template and can use it to configure a Credential Source.                                          |
| `credentials/register-client`        | Credential Clients                                                 | The controller verifies the external Client before it stores or rotates the key.                                          |
| `credentials/start-gateway`          | Gateway credentials                                                | A missing grant prevents access. Redeployment replaces the Gateway credential. Stopping the Agent removes it.             |
| `delivery/start-images`              | Runtime images                                                     | Each required image starts on its target architecture and serves the expected request.                                    |
| `delivery/verify-artifact`           | Release packaging                                                  | The caller retrieves the expected artifact from an isolated registry and verifies its identity.                           |
| `identity/connect-database`          | [PostgreSQL authentication](../reference/postgres-auth-binding.md) | A workload connects as the intended database role and fails with the wrong identity.                                      |
| `identity/manage-service-key`        | Service API keys                                                   | A service can use its new key. Revocation stops access and the CLI keeps the key out of its output.                       |
| `identity/provision-users`           | [User provisioning](../guides/deploy/scim-users.md)                | An administrator creates a user. SCIM updates directory users and groups without changing local grants.                   |
| `identity/sign-in`                   | [Authentication](../reference/authentication.md)                   | The user signs in through the configured issuer. Signing out ends the session.                                            |
| `installation/create-namespace`      | Namespaces                                                         | An authorized caller creates a Namespace. A conflicting request preserves the original Namespace.                         |
| `installation/initialize`            | Installation lifecycle                                             | The operator can use the installed API and Console. If setup fails, cleanup removes only resources that setup created.    |
| `installation/remove-namespace`      | [Namespaces](../reference/namespaces.md)                           | A live Agent blocks Namespace deletion. After the operator removes the Agent, deletion succeeds.                          |
| `installation/upgrade`               | Installation lifecycle                                             | Saved data and working Agents survive an upgrade or recovery.                                                             |
| `network/change-routing`             | [Gateway routing](../reference/gateway-routing.md)                 | Removing a preview closes its route. Another preview still responds.                                                      |
| `network/enforce-egress`             | Network policy                                                     | After a policy change, the destination receives only permitted requests.                                                  |
| `observability/dashboard`            | [Observability demo](ci/observability-demo.md)                     | Grafana shows the test installation's metrics and filtered logs.                                                          |
| `observability/read-controller-logs` | Controller logs                                                    | The operator identifies the failed API or Worker operation without disclosing credentials.                                |
| `observability/trace-audit`          | [Audit Log](../guides/topics/audit-log.md)                         | A permitted viewer links a caller, operation and result.                                                                  |
| `observability/trace-turn`           | Telemetry export                                                   | After export resumes, the telemetry backend shows the correct Agent's turn.                                               |
| `storage/commit-transaction`         | Persistence                                                        | The caller sees the complete change after a commit. A rollback leaves the previous state intact.                          |
| `tooling/check-boundaries`           | Repository checks                                                  | A contributor can locate a dependency that violates a workspace or module boundary.                                       |
| `tooling/preview-console`            | Console previews                                                   | A contributor opens a preview of the intended Console state and can inspect the controls.                                 |
| `tooling/publish-docs`               | Documentation and diagrams                                         | A contributor builds and previews documentation. The checks identify missing links or stale generated content.            |
| `tooling/review-change`              | Change review                                                      | A reviewer can inspect the proposed change, its evidence and the checks for the selected revision.                        |
| `tooling/select-tests`               | [CI selection](ci.md)                                              | CI selects the requested cases and rejects incomplete results.                                                            |

### Drivers

Choose the [Driver capability](../reference/drivers/selection.md#supported-selections)
that controls the result. OpenShell and Strands Box are implementations of
the [Sandbox Driver](../reference/drivers/sandbox.md).

| Scenario                                        | Feature                                                          | Expected result                                                                                                  |
| ----------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `drivers/channel/change-proxy`                  | [Channel](../reference/drivers/channel.md)                       | The new route works, old tunnels close and invalid authentication fails.                                         |
| `drivers/channel/deliver`                       | Channel                                                          | The reply reaches the requested thread. Disconnect stops delivery.                                               |
| `drivers/channel/lookup-directory`              | Channel directory                                                | The caller finds the intended recipient and cannot select an entry outside the permitted directory.              |
| `drivers/compute/manage-host`                   | [SSH Compute](../reference/drivers/ssh-compute.md)               | A workload runs on the authorized host. Removing it leaves other workloads intact.                               |
| `drivers/compute/reconnect`                     | [Kubernetes Compute](../reference/drivers/kubernetes-compute.md) | The Gateway reaches the intended Harness after replacement.                                                      |
| `drivers/configuration/apply`                   | [Configuration](../reference/drivers/configuration.md)           | Valid settings reach the workload. Rejected settings leave it unchanged.                                         |
| `drivers/credential-proxy/authorize`            | [Credential Proxy](../reference/drivers/credential-proxy.md)     | Only the approved client reaches the permitted provider.                                                         |
| `drivers/iam/grant-access`                      | [IAM](../reference/drivers/iam.md)                               | A grant applies to one resource. Withdrawal stops access.                                                        |
| `drivers/platform/customize-gateway`            | [Platform](../reference/drivers/platform.md)                     | The selected Agent Gateway receives only approved sidecars, mounts and routes.                                   |
| `drivers/plugin/approve-action`                 | [Plugin approvals](../flows/agent-plugin-approvals.md)           | Only the approved request changes the service. A retry does not repeat the change.                               |
| `drivers/plugin/publish`                        | Plugin catalog                                                   | A maintainer publishes a package. The consumer can select the intended version and inspect its requested access. |
| `drivers/plugin/use-tool`                       | [Plugin](../reference/drivers/plugin.md)                         | The selected tool reaches the service. Removing the plugin stops access.                                         |
| `drivers/repo/git-access`                       | [Repository policy](../reference/repository-credentials.md)      | Only the permitted Git ref changes. Withdrawal ends access.                                                      |
| `drivers/repo/manage-session`                   | Repository sessions                                              | The Worker opens and checks a repository session. Closing it releases its resources, including after recovery.   |
| `drivers/repo/read-public`                      | Public repositories                                              | The caller reads an allowed public repository without sending private credentials.                               |
| `drivers/repo/revoke-reader`                    | Repository policy                                                | Withdrawal closes the reader's existing connection and leaves its peer connected.                                |
| `drivers/repo/write`                            | Repository policy                                                | One approved API write reaches the intended repository.                                                          |
| `drivers/sandbox/openshell/enforce-policy`      | [OpenShell](../reference/drivers/openshell-sandbox.md)           | The deployed policy permits only the intended operations.                                                        |
| `drivers/sandbox/openshell/git-access`          | OpenShell                                                        | Reader and Contributor permissions restrict Git inside the Sandbox.                                              |
| `drivers/sandbox/openshell/isolate-workspace`   | OpenShell                                                        | An Agent can read its files. Its peer cannot.                                                                    |
| `drivers/sandbox/openshell/provision`           | OpenShell                                                        | Restarting the Sandbox preserves the workspace. Deleting it releases the workspace.                              |
| `drivers/sandbox/openshell/rotate-credential`   | OpenShell                                                        | A tool in the Sandbox uses the new credential and loses access under the old grant.                              |
| `drivers/sandbox/openshell/withdraw-plugin`     | OpenShell                                                        | Removing one plugin closes its routes. Other routes still work.                                                  |
| `drivers/sandbox/strands-box/enforce-policy`    | Strands Box                                                      | The Sandbox applies the selected policy and refuses a request outside it.                                        |
| `drivers/sandbox/strands-box/isolate-workspace` | [Strands Box](../reference/drivers/strands-box.md)               | The intended Agent retains its workspace. A peer cannot read it.                                                 |
| `drivers/sandbox/strands-box/replace-listener`  | Strands Box                                                      | Neither the Gateway nor the worker sends credentials to a replacement listener.                                  |
| `drivers/sandbox/strands-box/serve-model`       | Strands Box                                                      | The selected service handles a model turn through the configured launcher.                                       |
| `drivers/secret/rotate`                         | [Secret](../reference/drivers/secret.md)                         | A consumer reads the new value and loses access after removal.                                                   |
| `drivers/service-account/connect`               | [Service Account](../reference/drivers/service-account.md)       | The intended Agent can use the account. Deleting the account prevents new use.                                   |
| `drivers/token-service/renew`                   | [TokenService](../flows/token-service-static-custody.md)         | The consumer obtains a replacement token. Revoking the grant stops further use.                                  |

## End2End

These paths describe complete journeys. Selecting a QA Advisory topic does
not select an End2End journey. See [CI triggers](ci.md#when-do-separate-integration-workflows-run)
for when the workflows run.

| Scenario                            | Feature                                                  | Expected result                                                                                                      |
| ----------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `bootstrap/k3d`                     | [Local setup](../guides/quickstart.md)                   | The user starts a fresh local installation and signs in. Cleanup removes only the test cluster and its state.        |
| `bootstrap/k8s`                     | [Kubernetes installation](../guides/kubernetes-setup.md) | The operator installs OCE on a prepared cluster and verifies access, isolation and removal.                          |
| `delivery/qualify-image-pair`       | Release qualification                                    | The two published images work together to serve a real model turn.                                                   |
| `first-agent/api`                   | [HTTP API](../guides/http-api-agent.md)                  | The user configures one Agent through the API and verifies Slack, GitHub and a plugin together.                      |
| `first-agent/console`               | [Console](../reference/console.md)                       | The user configures Slack, GitHub and a plugin for one Agent in the Console and verifies that chat history persists. |
| `identity/provision-staging`        | SCIM                                                     | The operator provisions and removes the intended staging user and group.                                             |
| `identity/rehearse-sign-in`         | Staging authentication                                   | A user completes supervised sign-in on the release that passed qualification.                                        |
| `installation/operate-two-clusters` | Kubernetes installation                                  | The operator uses both clusters and verifies traffic restrictions and cleanup.                                       |
| `repository/compare-downloads`      | Repository access                                        | Two live Agents retrieve bytes that match an independent GitHub download.                                            |
| `repository/renew-and-withdraw`     | Repository access                                        | The Agent can still read after the original credential expires. Revoking access stops further reads.                 |
| `repository/withdraw-during-fetch`  | Repository access                                        | Revoking access interrupts a fetch. The same Agent can still chat.                                                   |

## Add or change a scenario

1. Reuse an existing path unless the caller needs a different result.
   Use lowercase letters and digits. Separate words with hyphens. A topic
   cannot also name a scenario. CI reserves `all` as a top-level selector.
2. Update [`qa-scenarios.json`](../../scripts/ci/qa-scenarios.json) and this
   page together. For `qa`, put paths that start with `drivers/` under
   [Drivers](#drivers) and all other paths under [Product features](#product-features).
   Put each `end2end` path under [End2End](#end2end).
3. Run `pnpm docs:check` from the repository root. Each catalog path must
   appear once in the correct table. [Register the test in CI](ci.md#register-a-test-under-a-scenario)
   to associate it with its path and existing setup.
