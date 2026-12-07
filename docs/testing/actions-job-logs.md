# Test Actions job logs on installed OpenShell

This test **clears all repository access on the first Agent**. Reserve two
disposable Dedicated OpenClaw Agents for this test alone. Use Kubernetes,
OpenShell service mode, synchronized clocks, an authorized model with native
exec, and the image containing the [job reader](../reference/repository-credentials/actions-job-logs.md).
In one Namespace and App installation, assign each Agent Read with job logs
for a different private repository. Deploy both.

Before running, check that clearing the first Agent will leave no separate
route to `api.github.com` or the storage hosts on port 443. Include wildcards
and any public GitHub metadata route derived for curl. Such access can
survive withdrawal and prevent this test from proving host denial. Choose
another disposable fixture if needed.

Choose two known failed jobs. Each log must give one exit diagnostic and one
error line. Independently verify the exit code and one-based line number.
Set `OCC_TEST_QA_ACTIONS_INPUT_FILE` to a private JSON file with
`namespaceId`, `runtimeImage` (full digest reference), `withdraw` and `peer`.
Both Agent objects need `agentId`, `revisionId`, `version` (saved
`repositoryAssignmentVersion`), numeric ID strings `repository` and `job`,
and integers `exitCode` and `errorLine`.

For example, the first Agent object can have this shape. Replace all values.
Use different Agent, revision, repository and job IDs for the peer.

```json
{
  "agentId": "agt_<uuid>",
  "revisionId": "rev_<uuid>",
  "version": "<32 lowercase hexadecimal digits>",
  "repository": "76",
  "job": "34",
  "exitCode": 7,
  "errorLine": 2
}
```

Set `OCC_TEST_QA_ACTIONS_WITHDRAW_AGENT` to the first Agent ID.
Supply `OCC_URL`, `OCC_SERVICE_KEY_FILE` and the four
`OCC_TEST_OPENSHELL_TOKEN_SERVICE_` Gateway management inputs in the
[manifest](../../scripts/ci/test-suites/qa-matrix.json). Permit reads,
chat and the specified Clear. Use a service key file with the key in `data.key`.
The OCC HTTP and Gateway HTTPS origins must use loopback.
Set `OCC_TEST_QA_ARTIFACTS` to a fresh private
directory outside the attempt. Use private regular files for both JSON inputs.

```sh
CI_RUNNER_DEADLINE_MS=$(node -p 'Date.now()+2400000') CI_RUNNER_TEST_TIMEOUT_MS=1800000 \
OCC_TEST_QA_INSTALLATION=kubernetes OCC_TEST_QA_PRESET=OpenClaw \
OCC_TEST_QA_SCENARIOS=openshell-actions-logs \
node scripts/ci/run-tests.ts run qa-matrix --lifecycle complete \
  --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
```

Check `result.json` in the attempt and `matrix.json` under the evidence directory.
Require a passing `openshell-actions-logs` stage. Expect both reads,
a policy denial for the peer job on the first Agent,
withdrawal on the same revision and another successful peer read. A separate
fresh request checks host denial even if the reader stops locally. Previously
issued links can remain usable until expiry.

When the scenario repeats a job, it checks the earlier read through the
same log snapshot that starts the next probe. It checks both Agents again
before Clear. It checks withdrawal, transport and exclusion against one
final snapshot for the first Agent, then revisits the peer read.

A green stage still needs an operator check. Keep the pair exclusive until
all turns and any retries have stopped. For each prompt, verify exactly one
foreground execution of the intended command in the original revision.
Check the tool history and the bounded Sandbox records from before the
first turn through settlement. Count matching decisions before using their
times to place them. The receipt identifies a result. Stock OpenShell does
not attach that receipt or an execution ID to the network decision.

Require consistent evidence for **each** read, including the earlier
success and both peer reads. If you have terminal API or storage responses,
they must agree with the redirect and successful download. For exclusion,
verify one policy rejection of the exact request and no forwarding. A DNS
or connection refusal after Clear identifies only the host. An independent
storage endpoint is needed to verify the headers it receives.

Treat missing history, overlapping work, duplicates, clock uncertainty or
contradictory records as inconclusive for the affected claim. Include late
records and traffic just outside a turn. If you cannot separate repeated
reads of the same job, do not infer attribution from timestamps alone.

Leave access withdrawn. If interrupted, inspect the original assignments,
turns, Providers and `actions-*.txt` in the QA artifacts. Reconcile Clear
before any retry. After turns stop, remove only verified test files and
retire the reserved Agents. Never publish logs or signed links.
