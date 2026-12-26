---
rfc: index.md
---

# Choose a topic and a scenario

[Decision](index.md) · [QA Advisory assignments](advisory.md) · [Current selectors and lanes](routing.md) · [End2End environments](end2end.md)

## How to choose a path

Start with the result a caller needs. Choose a feature under [QA Matrix](#proposed-scenario-catalog)
or a complete [End2End use case](#end2end). Use `{topic}+/{scenario}`.
Each slash separates one feature level. The last segment names the scenario.
Match `[a-z0-9]+(?:-[a-z0-9]+)*` in each segment. A path cannot be both a topic
and a scenario. These names are proposals. Run today's [native selectors](routing.md).

- Choose `agent/chat` for a user who resumes a private conversation. HTTP,
  browser, persistence and denied-read tests can share this owner. Selecting
  `agent` includes every Agent scenario. It does not select `first-agent`.
- Choose `drivers/sandbox/openshell/git-access` when the OpenShell policy is
  the behavior under test. Running chat in OpenShell still uses `agent/chat`.
- Choose `first-agent/console` when the user must set up several features in
  the Console and verify them together. The API procedure is a separate use case.

Give each test one owner. Keep supporting checks, negative cases and retries
with that outcome. Split only independent results. Share helpers and preserve
[fixture lifetimes](merge.md#stage-2-exit-criteria) when splitting a test.

## Proposed scenario catalog

The [OCE maintainer team](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/CODEOWNERS#L1-L8)
reviews these assignments. The owner column names the feature or contract
responsible for the result. CI maintainers own selection and reporting.
This catalog specifies **52 QA Matrix scenarios** and **11 End2End scenarios**.
It includes gaps. An entry alone establishes no passing coverage.

### Product features

| Scenario | Feature owner | What the caller must observe |
| --- | --- | --- |
| `agent/chat` | [Agent chat](../../../docs/reference/agent-http-chat.md) | Resume a conversation, recall a previous turn and deny an unrelated user. |
| `agent/configure-search` | Harness configuration | An explicit search setting takes effect and survives Pod replacement. |
| `agent/deploy` | [Agent lifecycle](../../../docs/reference/agents.md) | The selected deployment serves requests. Stop removes its workload. |
| `agent/diagnose` | [Runtime logs](../../../docs/guides/topics/agent-logs.md) | An authorized operator finds the right deployment's logs without exposing credentials. |
| `agent/edit-workspace` | [Workspace files](../../../docs/guides/topics/workspace-files.md) | An authorized edit persists. A denied write leaves the file intact. |
| `agent/first-start` | First Agent setup | Run setup twice and verify the same Agent answers and retains its identity. |
| `agent/install-skill` | Agent Skills | The Harness runs the chosen Skill after a failed update and retry. |
| `agent/manage-preset` | [Presets](../../../docs/reference/presets.md) | Replacing or deleting a Preset preserves [existing drafts](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/presets-controller.test.ts#L775). |
| `agent/override-harness` | [Harness execution](../../../docs/reference/harness-execution.md) | The selected Harness receives the turn. Removing the grant stops access. |
| `agent/recover` | Agent lifecycle | Restore the intended session after restart, or refuse an unidentified caller without replay. |
| `agent/search-memory` | [Remote Harness](../../../docs/guides/topics/remote-harness.md) | A [Memory search](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/harness-topology-k3d-real.mjs#L6446) finds content that exists only on the remote workspace. |
| `agent/switch-model` | Model configuration | The selected provider receives the next turn. |
| `automation/manage-schedule` | [Agent automations](../../../docs/reference/agent-automations.md) | Edit and run a schedule, reject a stale edit, inspect history and delete it. |
| `credentials/manage-source` | [Credential Sources](../../../docs/reference/credential-sources.md) | A binding blocks deletion. Removing it permits deletion. |
| `credentials/start-gateway` | Gateway credentials | Deny a missing grant, replace the Gateway value on redeploy and remove it on Stop. |
| `identity/connect-database` | [PostgreSQL authentication](../../../docs/reference/postgres-auth-binding.md) | A workload connects as the intended database role and fails with the wrong identity. |
| `identity/sign-in` | [Authentication](../../../docs/reference/authentication.md) | The configured issuer starts the right session. Sign-out ends it. |
| `installation/initialize` | Installation lifecycle | The operator can use the installed API and Console. Failed setup recovers owned resources. |
| `installation/remove-namespace` | [Namespaces](../../../docs/reference/namespaces.md) | A live Agent blocks deletion. Removing it lets the operator retry. |
| `installation/upgrade` | Installation lifecycle | Saved data and working Agents survive an upgrade or recovery. |
| `network/change-routing` | [Gateway routing](../../../docs/reference/gateway-routing.md) | Removing a preview closes its route. A peer preview still responds. |
| `network/enforce-egress` | Network policy | After a policy change, the destination receives only permitted requests. |
| `observability/dashboard` | [Observability demo](../../../docs/testing/ci/observability-demo.md) | Grafana shows the test installation's metrics and filtered logs. |
| `observability/trace-audit` | [Audit Log](../../../docs/guides/topics/audit-log.md) | A permitted viewer links a caller, operation and result. |
| `observability/trace-turn` | Telemetry export | After export resumes, the backend shows the intended Agent's turn. |
| `delivery/start-images` | Runtime images | Each required image starts on its target architecture and serves the expected request. |
| `delivery/verify-artifact` | Release packaging | Retrieve the expected artifact from an isolated registry and verify its identity. |
| `tooling/select-tests` | [CI selection](../../../docs/testing/ci.md) | Select the intended cases and reject incomplete evidence. |

### Drivers

Use the eleven [Driver capabilities](../../../docs/reference/drivers/selection.md#supported-selections).
Spell `credential_proxy`, `token_service` and `service_account` with hyphens.
OpenShell and Strands Box are [Sandbox](../../../docs/reference/drivers/sandbox.md) implementations.

| Scenario | Feature owner | What the caller must observe |
| --- | --- | --- |
| `drivers/channel/change-proxy` | [Channel](../../../docs/reference/drivers/channel.md) | The new route works, old tunnels close and invalid authentication fails. |
| `drivers/channel/deliver` | Channel | The reply reaches the requested thread. Disconnect stops delivery. |
| `drivers/compute/manage-host` | [SSH Compute](../../../docs/reference/drivers/ssh-compute.md) | Place a workload on the authorized host, then remove it without affecting peers. |
| `drivers/compute/reconnect` | [Kubernetes Compute](../../../docs/reference/drivers/kubernetes-compute.md) | The Gateway reaches the intended Harness after replacement. |
| `drivers/configuration/apply` | [Configuration](../../../docs/reference/drivers/configuration.md) | Valid settings reach the workload. Rejected settings leave it unchanged. |
| `drivers/credential-proxy/authorize` | [Credential Proxy](../../../docs/reference/drivers/credential-proxy.md) | Only the approved client reaches the permitted provider. |
| `drivers/iam/grant-access` | [IAM](../../../docs/reference/drivers/iam.md) | A grant applies to one resource. Withdrawal stops access. |
| `drivers/plugin/approve-action` | [Plugin approvals](../../../docs/flows/agent-plugin-approvals.md) | Only the approved request changes the service, once. |
| `drivers/plugin/use-tool` | [Plugin](../../../docs/reference/drivers/plugin.md) | The selected tool reaches the service. Removing the plugin stops access. |
| `drivers/repo/git-access` | [Repository policy](../../../docs/reference/repository-credentials.md) | Only the permitted Git ref changes. Withdrawal ends access. |
| `drivers/repo/revoke-reader` | Repository policy | Withdrawal closes the reader's existing connection and leaves its peer connected. |
| `drivers/repo/write` | Repository policy | One approved API write reaches the intended repository. |
| `drivers/sandbox/openshell/enforce-policy` | [OpenShell](../../../docs/reference/drivers/openshell-sandbox.md) | The deployed policy permits only the intended operations. |
| `drivers/sandbox/openshell/git-access` | OpenShell | Reader and Contributor permissions restrict Git inside the Sandbox. |
| `drivers/sandbox/openshell/isolate-workspace` | OpenShell | An Agent can read its files. Its peer cannot. |
| `drivers/sandbox/openshell/provision` | OpenShell | Restart retains the workspace. Deletion releases it. |
| `drivers/sandbox/openshell/rotate-credential` | OpenShell | A sandboxed tool uses the replacement and loses the withdrawn grant. |
| `drivers/sandbox/openshell/withdraw-plugin` | OpenShell | Removing one plugin closes its routes. Other routes still work. |
| `drivers/sandbox/strands-box/isolate-workspace` | [Strands Box](../../../docs/reference/drivers/strands-box.md) | The intended Agent retains its workspace. A peer cannot read it. |
| `drivers/sandbox/strands-box/replace-listener` | Strands Box | Neither the Gateway nor the worker sends credentials to a replacement listener. |
| `drivers/sandbox/strands-box/serve-model` | Strands Box | The selected service handles a model turn through the configured launcher. |
| `drivers/secret/rotate` | [Secret](../../../docs/reference/drivers/secret.md) | A consumer reads the new value and loses access after removal. |
| `drivers/service-account/connect` | [Service Account](../../../docs/reference/drivers/service-account.md) | A provisioned account works for the intended Agent. Deletion stops new use. |
| `drivers/token-service/renew` | [TokenService](../../../docs/flows/token-service-static-custody.md) | The consumer obtains a replacement. Revocation ends use of the grant. |

### End2End

Keep each journey on its [authorized caller](routing.md) until the replacement
can prove the result. A QA topic never selects a journey.

| Scenario | Feature owner | What the caller must observe |
| --- | --- | --- |
| `bootstrap/k3d` | [Local setup](end2end.md#bootstrap) | Start clean, sign in and remove only the test cluster and state. |
| `bootstrap/k8s` | Kubernetes installation | Install on a prepared cluster and verify access, isolation and removal. |
| `first-agent/api` | [HTTP API](end2end.md#first-agent) | Configure one Agent through the API. Verify Slack, GitHub and a plugin together. |
| `first-agent/console` | Console | Complete the same journey through the Console and retain chat history. |
| `delivery/qualify-image-pair` | Release qualification | The specified published image pair serves a real turn together. |
| `identity/provision-staging` | SCIM | Provision and remove the intended staging user and group. |
| `identity/rehearse-sign-in` | Staging authentication | Complete supervised sign-in against the qualified release. |
| `installation/operate-two-clusters` | Kubernetes installation | Operate across both clusters and verify traffic restrictions and cleanup. |
| `repository/compare-downloads` | Repository access | Two live Agents retrieve bytes that match an independent GitHub download. |
| `repository/renew-and-withdraw` | Repository access | Read across actual issuer expiry, then verify withdrawal. |
| `repository/withdraw-during-fetch` | Repository access | Withdraw access during a fetch. The same Agent can still chat. |
